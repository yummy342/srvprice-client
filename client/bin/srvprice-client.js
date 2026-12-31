#!/usr/bin/env node
'use strict';

// srvprice 客户端 · 第一期骨架 CLI
//   node bin/srvprice-client.js start          起本地桥（127.0.0.1:8790）
//   node bin/srvprice-client.js status         看配置/桥/流程库状态
//   node bin/srvprice-client.js token [--show] 看桥 token（默认打码）
//   node bin/srvprice-client.js list [--provider X] [--json]  只读列资源
//   node bin/srvprice-client.js flows           校验流程库
//   node bin/srvprice-client.js flow run <id> [--dry-run]     生成执行计划
//   node bin/srvprice-client.js voice "<text>" 说话测试
//   node bin/srvprice-client.js listen --mic   麦克风录音 + whisper 识别

const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const cfg = require('../lib/config');
const bc = require('../lib/bridgeclient');
const { createBridge } = require('../lib/bridge');
const { listHosts } = require('../lib/inventory');
const site = require('../lib/site');
const purchase = require('../lib/purchase');
const { loadFlows, planFlow, runFlow, resolveFlowVars, validateFlow, eventsToFlow } = require('../lib/flows');
const flowhealth = require('../lib/flowhealth');
const flowlib = require('../lib/flowlib');
const referrals = require('../lib/referrals');
const referralConfig = require('../lib/referralconfig');
const fm = require('../lib/freemodel');
const tx = require('../lib/tokenexchage');
const fq = require('../lib/freequota');
const freepub = require('../lib/freepublish');
const reminders = require('../lib/reminders');
const notifylib = require('../lib/notify');
const quotaPush = require('../tools/quota-push');
const commandlib = require('../lib/command');
const intentlib = require('../lib/intent');
const { speak, check: voiceCheck } = require('../lib/voice');
const stt = require('../lib/stt');
const recorder = require('../lib/recorder');
const vaultlib = require('../lib/vault');
const models = require('../lib/models');
const { createPublisherClient } = require('../lib/publisher');
const publisherlib = require('../lib/publisher');
const userconfig = require('../lib/userconfig');
const secrets = require('../lib/secrets');
const srvpriceSession = require('../lib/srvprice_session');
const supervisor = require('../lib/supervisor');
const setuplib = require('../lib/setup');
const articlefile = require('../lib/articlefile');
const skilllib = require('../lib/skill');
const capabilities = require('../lib/capabilities');
const initlib = require('../lib/init');
const chrome = require('../lib/chrome');
const ports = require('../lib/ports');
const humana = require('../lib/humanactions');
const formats = require('../lib/formats');
const humangate = require('../lib/humangate');
const flowdoctor = require('../lib/flowdoctor');
const publishflow = require('../lib/publishflow');
const publishledger = require('../lib/publishledger');
const platformstate = require('../lib/platformstate');
const workflowconfig = require('../lib/workflowconfig');
const videopublish = require('../lib/videopublish');
const videoaccounts = require('../lib/videoaccounts');
const accountpicker = require('../lib/accountpicker');
const videoengage = require('../lib/videoengage');
const engagediscover = require('../lib/engagediscover');
const engagepolicy = require('../lib/engagepolicy');
const stats = require('../lib/stats');
const { createMcpBridge } = require('../lib/mcpbridge');
const mcpworker = require('../lib/mcpworker');
const release = require('../lib/release');
const releaseConfig = require('../lib/release/config');
const releaseCreds = require('../lib/release/credentials');
const releaseGithub = require('../lib/release/github');
const { inferContentType } = require('../lib/release/http');
const state = require('../lib/state');

const args = process.argv.slice(2);
const cmd = args[0];
function has(flag) { return args.includes(flag); }
function val(flag, fallback) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : fallback;
}
function vals(flag) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1] !== undefined) out.push(args[i + 1]);
  }
  return out;
}
function out(obj) { process.stdout.write(JSON.stringify(obj, null, 2) + '\n'); }
// 带值选项：解析位置参数时跳过其值（如 --accounts main）。
const POSITIONAL_VALUE_FLAGS = new Set(['--accounts', '--slots', '--comments', '--comment', '--approval', '--status']);
function parsePositionalIds(start) {
  const list = [];
  for (let i = start; i < args.length; i++) {
    const a = String(args[i] || '');
    if (a.startsWith('--')) { if (POSITIONAL_VALUE_FLAGS.has(a) && i + 1 < args.length) i++; continue; }
    if (a) list.push(a);
  }
  return list.join(',');
}

function printPlan(plan, warnings) {
  const price = plan.price || {};
  console.log(`${plan.provider_label || plan.provider} ${plan.name}`);
  console.log(`  套餐 ID：${plan.id}`);
  if (price.first_year_cny != null) console.log(`  首年：¥${price.first_year_cny}`);
  if (price.monthly_cny != null) console.log(`  月付：¥${price.monthly_cny}`);
  if (price.renew) console.log(`  续费：${price.renew}`);
  if (plan.eligibility && plan.eligibility !== 'all') console.log(`  资格：${plan.eligibility}`);
  if (plan.purchase_limit) console.log(`  限购：${plan.purchase_limit}`);
  if (plan.requires_icp) console.log('  备案：大陆机房需要实名与备案（人工办理）');
  if (plan.deadlines) console.log(`  截止：${plan.deadlines}`);
  if (plan.source_url) console.log(`  来源：${plan.source_url}`);
  for (const c of purchase.caveats(plan, warnings)) console.log(`  注意：${c}`);
}

// 把单个 step 交给正在运行的本地桥（桥再转给扩展执行）。token 必须匹配。
// 超时要覆盖扩展侧最坏情况：注入超时 8s + 导航后 verify 轮询（步骤自带，最长 20s）
function bridgePort() {
  // supervisor 可能选 8791/8792…；bc 默认 cfg.defaultPort() 会打错端口。
  const rt = userconfig.runtime();
  return rt.bridge_port || cfg.defaultPort();
}

function daemonExec(step, timeoutMs = 45000) {
  return bc.execStep(step, timeoutMs, { port: bridgePort() });
}

function daemonPost(pathname, payload, timeoutMs = 8000) {
  return bc.postJson(pathname, payload, timeoutMs, { port: bridgePort() });
}

// /probe 统一解析：失败必须显式报出来，不能当成“页面没这个标题”。
async function probePageTexts(timeoutMs = 20000) {
  const probe = await daemonPost('/probe', {}, timeoutMs);
  if (!probe || probe.ok === false) {
    return { ok: false, error: (probe && probe.error) || '/probe 失败' };
  }
  const frames = (probe.detail && probe.detail.frames) || [];
  return { ok: true, texts: frames.map((f) => String(f.text_sample || '')), frames };
}

// 页面还在加载时 /probe 会超时（知乎内容管理实测），重试一次再判失败。
async function probePageTextsRetry(attempts = 2, gapMs = 2500) {
  let pr;
  for (let i = 0; i < attempts; i += 1) {
    pr = await probePageTexts();
    if (pr.ok) return pr;
    if (i + 1 < attempts) await new Promise((res) => setTimeout(res, gapMs));
  }
  return pr;
}

function daemonOverlay(overlay) {
  return daemonPost('/overlay', { overlay });
}

// 走 /exec 的 close 动作（扩展里执行），老版桥也能用，不要求重启本地桥
function daemonCloseTabs(ids) {
  if (!ids || !ids.length) return Promise.resolve({ ok: true, closed: [] });
  return daemonExec({ step_id: 'close-tabs', do: { action: 'close', tab_ids: ids } }, 15000)
    .then((r) => {
      if (!r || !r.ok) return { ok: false, closed: [], error: (r && r.error) || 'close failed' };
      const m = /closed:([\d,]+)/.exec(String(r.detail || ''));
      return { ok: true, closed: m ? m[1].split(',').map(Number) : [] };
    });
}

function splitText(t) {
  return String(t || '').split('|').map((s) => s.trim()).filter(Boolean);
}

// 页面内人工门 + 自动放行：
//   - 右下角「我已完成」永远是兜底
//   - 页面一满足 auto 条件（文本/URL）就自动继续，不需要回 agent 里说“我登录好了”
//   - 敏感步（写操作/密钥）绝不自动放行，只认按钮
// 人机门统一实现（lib/humangate）；这里补 /probe 自动检测
const gate = humangate.makeWaitHuman(daemonExec, {
  probe: async () => {
    const p = await daemonPost('/probe', {}, 10000);
    const frames = (p && p.detail && p.detail.frames) || [];
    return {
      texts: frames.map((f) => String(f.text_sample || '')),
      urls: frames.map((f) => String(f.url || '')),
    };
  },
});

function waitHumanGate(flowTitle, step, ctx) {
  return gate(step, Object.assign({}, ctx || {}, { title: flowTitle }));
}

// 终端读一行（非机密，如账号）
function askLine(prompt) {
  return new Promise((resolve) => {
    process.stderr.write(prompt);
    const stdin = process.stdin;
    stdin.setEncoding('utf8');
    stdin.resume();
    let buf = '';
    const onData = (d) => {
      buf += String(d);
      const i = buf.indexOf('\n');
      if (i < 0) return;
      stdin.pause();
      stdin.removeListener('data', onData);
      resolve(buf.slice(0, i).replace(/\r$/, '').trim());
    };
    stdin.on('data', onData);
  });
}

// 终端读密码（不回显；非 TTY 时按普通行读取）
function askPassword(prompt) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    if (!stdin.isTTY) {
      let buf = '';
      stdin.setEncoding('utf8');
      stdin.resume();
      stdin.on('data', (d) => {
        buf += d;
        const i = buf.indexOf('\n');
        if (i >= 0) {
          stdin.pause();
          resolve(buf.slice(0, i).replace(/\r$/, ''));
        }
      });
      return;
    }
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let text = '';
    const onData = (ch) => {
      if (ch === '\u0003') { process.stderr.write('\n'); process.exit(130); }
      if (ch === '\r' || ch === '\n') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stderr.write('\n');
        resolve(text);
        return;
      }
      if (ch === '\u007f' || ch === '\b') { text = text.slice(0, -1); return; }
      text += ch;
    };
    stdin.on('data', onData);
  });
}

function parseVars() {
  const provided = {};
  for (const s of vals('--var')) {
    const i = String(s).indexOf('=');
    if (i < 1) return { error: '--var 需要 k=v 形式' };
    provided[String(s).slice(0, i)] = String(s).slice(i + 1);
  }
  const varsArg = val('--vars');
  if (varsArg) {
    for (const part of String(varsArg).split(',')) {
      if (!part) continue;
      const i = part.indexOf('=');
      if (i < 1) return { error: '--vars 需要 k=v,k2=v2 形式' };
      provided[part.slice(0, i)] = part.slice(i + 1);
    }
  }
  return { provided };
}

function daemonGet(pathname, timeoutMs = 8000) {
  return new Promise((resolve) => {
    http.get({
      host: '127.0.0.1',
      port: bridgePort(),
      path: pathname,
      timeout: timeoutMs,
      headers: { 'x-srvprice-token': cfg.readToken() }
    }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (_) { resolve(null); } });
    }).on('error', () => resolve(null)).on('timeout', function () { this.destroy(); resolve(null); });
  });
}

// 公网核验：HTTP 200 + <title>（发布腿用）
function verifyPublic(url) {
  return new Promise((resolve) => {
    const mod = String(url).startsWith('https:') ? require('https') : require('http');
    const req = mod.get(url, {
      timeout: 20000,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
          + '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
      }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        resolve({ status: res.statusCode, location: res.headers.location });
        return;
      }
      let body = '';
      res.on('data', (d) => { body += d; if (body.length > 200000) req.destroy(); });
      res.on('end', () => {
        const m = /<title[^>]*>([^<]*)<\/title>/i.exec(body);
        resolve({ status: res.statusCode, title: m ? m[1].trim() : '' });
      });
    });
    req.on('error', (e) => resolve({ error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }); });
  });
}

function daemonState() {
  return new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: cfg.defaultPort(), path: '/state', timeout: 3000 }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (_) { resolve(null); } });
    }).on('error', () => resolve(null));
  });
}

async function main() {
  if (!cmd) {
    // 一句话启动：`srvc`（或 node bin/srvprice-client.js）直接给 7 个主功能菜单。
    process.stdout.write(require('../lib/main_features').text() + '\n');
    process.stdout.write('\n一句话启动：srvc ｜ 全部命令：srvc --help ｜ 能力地图：srvc capabilities\n');
    return 0;
  }

  if (cmd === 'jxz') {
    // 建小站本机 client（配对/本机桥/任务/部署管路）：实现在 lib/jxzcmd.js + lib/jxz/；
    // 管路定义/模板包/部署脚本在包根 jxz-pipelines/（不进 npm 发布内容，可用 JXZ_PIPELINES_DIR 或 config.pipelines_dir 覆盖）。
    return await require('../lib/jxzcmd').main(args.slice(1));
  }

  if (cmd === '-h' || cmd === '--help') {
    process.stdout.write([
      'srvprice 客户端（第一期骨架）',
      '  jxz <命令>                建小站本机 client（配对/本机桥/任务/部署管路；srvc jxz help 看全部命令）',
      '  start [--pair]            起本地桥（127.0.0.1:8790；--pair 自动打开配对页）',
      '  status                    配置 / 流程库概览',
      '  capabilities [--json]     能力地图 / 给 agent 的稳定契约',
      '  geo report [--slug srvprice] [--json] [--out <file>]',
      '                            从 xgeo 看板拉状态，输出 GEO 报告（体检/工单/采样/发布/蓝图）',
      '  features [--json]         接入 MCP 后的 7 个主要功能（用户视角）',
      '  init [--yes]              安装 SKILL 到 agent；--yes 同时写 MCP 配置',
      '  mcp serve                 MCP stdio server（能力目录 + 固定管路入口）',
      '  marketing demo            营销试跑：不登录、不真发，先看发布计划',
      '  marketing run --new|--file [--resume id] [--confirm] [--publish]  固定管路：intake→draft→assets→preview→login→submit→verify→report',
      '                            --new 由生成管线产稿（SRVPRICE_GENERATE_CMD）；--file/--body 发布已有内容',
      '  marketing status          最近的营销管路运行记录',
      '  marketing setup           设置写作/生图 key（DPAPI 本地保存，不进 npm 包/环境变量）',
      '  marketing settings        查看营销设置（key 打码）',
      '  login                     浏览器打开 srvprice.com 点登录（扩展读 Cookie，终端不输密码）',
      '  login --srvprice          在终端输入 srvprice.com 邮箱/密码',
      '  login --local             GEO 本地账号登录（没有 srvprice 账号时）',
      '  login --tokenexchange     旧 TokenExchage 账号登录',
      '  accounts list|create|disable|enable|password  管理 GEO 本地账号（管理员）',
      '  logout                    清除本机登录态',
      '  token [--show]            查看桥 token（默认打码）',
      '  list [--provider X] [--json]',
      '                            只读列出资源（经 srvprice CLI，强制 read-only）',
      '  prices [--vendor X] [--verified] [--json]',
      '                            网站周快照（30 条优惠价；未复核的会标出来源日期）',
      '  compare <domain> [--json] 域名各渠道首年/续费比价（站点实时接口）',
      '  site guide --subject <m> --goal <g> [--country US] [--json]',
      '                            建站方案：按主体/用途给收款渠道、模板建议、上线前检查清单与流程（建小站公开接口）',
      '  purchase list [--provider X]   列出可买套餐',
      '  purchase show <plan-id>        套餐详情（价格、资格、续费、快照日期）',
      '  purchase open <plan-id> --yes  打开厂商官网购买入口（人工付款；不代下单）',
      '  purchase done <plan-id>        买完对差集，确认新机器已进列表',
      '  say "<一句话>" [--run]    意图路由：返回建议命令；--run 直接执行',
      '  freemodel key|copy|status 从 alli 控制台取 freemodel key（只复制，不打印明文）',
      '  tokenexchage market listings|health|subs|offerings  只读查看 tokenexchage 市场',
      '  quota claim [--vendor X] [--exclude a,b] [--model name ...] [--all-models] [--dry-run] [--keep-tab]  免费额度自动领取（可指定模型/全选）',
      '  quota models --vendor X  列出可勾选模型 / free_models 免费模型清单（不领取）',
      '  quota reminders [--days N] [--out <file>] [--notify]  免费额度到期提醒（--notify 推送邮件/IM）',
      '  quota publish [--check] [--out <file>]  生成三站共享 canonical 免费额度 JSON',
      '  quota push [--out <file>] [--target 165|43|all]  推送 canonical 到 165/43',
      '  platforms list [--group official|relay] | platforms show --id <id> | platforms gaps',
      '  platforms probe [--platforms a,b]  探测各平台登录态并写入 platform-state.json',
      '                            五项 bridge 沉淀字段（key 位置/免费入口/套餐/邀请/价格）',
      '  platforms clis [install] [--dry-run] [--only id] [--scripts] 平台 CLI 清单/一键安装',
      '  flows                     校验流程库',
      '  flow run <id> [--dry-run] 生成执行计划（骨架默认 dry-run）',
      '  flow doctor --platform <p> [--draft-url URL] [--live] [--promote]  |  flow doctor --all [--live] 检查/提升 publish flow',
      '  flow promote <p>          把已有 validated_url 的 flow 提升为 active（未验证拒绝）',
      '  workflow run --file <md> --platforms a,b [--publish] [--dry-run]  固定发布状态机',
      '  workflow status [run_id] [--summary]  |  workflow resume <run_id>  |  workflow tick',
      '  workflow config [--set k=v]  |  workflow run --today  |  workflow daily（cron 入口：读 workflow.json、写报告、执行 notify_cmd）',
      '  video add --spec jobs.json | --dir <taskdir> [--platforms a,b] [--accounts x,y | --slots 1,2 | --pick] [--publish-at T] [--dry-run]',
      '  video list [--status] | video tick [--live] [--limit N] | video retry <id> | video cancel <id>',
      '                            产品视频自动发布（抖音/小红书/视频号/B站，经扩展浏览器执行；--pick 弹多选框选账号×平台）',
      '  video accounts list | matrix | order a,b,c | save <name> [--platform p | --platforms a,b] | use [<name|序号>] [--platform p]',
      '  video accounts login [<name>] [--platforms a,b]   清目标平台 cookie 并打开登录页窗口；登录后 save <name>',
      '                            视频平台多账号 cookie 快照（按平台存；同一账号名跨平台对齐；use 不带参数弹出单选窗口）',
      '  video engage add --spec spec.json | --platform p --url URL --accounts a,b [--like] [--comment "文案"|--comments "a||b"] [--reply-latest|--reply-keyword 词|--reply-comment-id id] [--approval draft|approved] [--from-candidates file --candidate-ids a,b] [--publish-at T] [--stagger-seconds N] [--dry-run]',
      '  video engage list [--status] | tick [--live] [--limit N] | retry <id> | cancel <id>',
      '  video support [--json]    视频线模型支持包：脚本/配音/视频等角色的默认模型与当前可用性（只读）',
      '  video engage comments --platform p --url URL [--limit N] [--out file]     只读抓评论',
      '  video engage discover --platform p --query 词|--hashtag 话题 [--limit N] [--out file] [--dry-run]',
      '  video engage candidates list [--status] | approve <ids> [--accounts a,b] [--comments "a||b"] [--dry-run] | reject <ids>',
      '  video engage policy       打印限速策略与今日用量',
      '                            多账号互赞/互评/回复队列（小红书/抖音/B站/快手；视频号标记 manual；经扩展浏览器执行）',
      '  step run <flow-id> <step-id> [--force]',
      '                            让扩展执行单个步骤（需要桥 + 扩展已连接）',
      '  overlay "<text>" [--title T] [--status running|waiting|done|fail] [--ack "按钮"]',
      '                            在页面右下角浮层显示内容',
      '  ack                       查看用户最近一次浮层确认',
      '  probe                     取当前页面的文本样本和按钮文案（校准用）',
      '  storage-state [--platform csdn] [--out file]',
      '                            导出当前页登录态到本地文件（含 Cookie，不打印内容）',
      '  cookies export --platforms a,b [--urls u1,u2] [--domains d1,d2] [--out file] [--account id]',
      '                            从当前浏览器批量导出登录 Cookie（含 HttpOnly，不打印值）',
      '  cookies import --file <导出文件> [--platforms a,b]',
      '                            把 Cookie 导入当前浏览器，用于专用 Chrome 继承登录态',
      '  cookies account [id]      查看/设置默认 cookie 平台主账号（如 aliyun_119…；不用 acc1/acc2）',
      '  cookies list              列出本机按平台主账号分包的 cookie 包与平台账号身份',
      '  cookies save [--account 平台主账号] [--platforms a,b] [--file f] [--no-report]',
      '                            按平台主账号保存 Cookie 包（含各域平台账号身份；存 accounts/<id>/）并上报元数据',
      '  cookies restore [--account 平台主账号] [--file f] [--force]',
      '                            回填 Cookie（--file 缺失即报错；包账号不符需 --force；无账号时回退旧版扁平包）',
      '  cookies report [--account id] [--no-machine-info] [--no-ip]',
      '                            把本机 cookie 包元数据（数量/账号/机器哈希/IP）上报 console，不含 cookie 值',
      '  cookie keepalive [--platforms a,b] [--days N] [--all] [--dry-run]',
      '                            到期前用专用 Chrome 重访平台续期登录 Cookie（需先 up）',
      '  quota summary [--json]    免费资源总览：可领免费额度（平台+总量）与免费模型（平台+数量）',
      '  plan find --model <name>  指定模型找节省方案（免费额度/资源包/节省计划/市场卖家/Token Plan）',
      '  plan best --model <name> --tokens <月用量> [--months N]  最优组合/最优选择：免费先抵，候选按覆盖成本升序',
      '  plan auto --model <name> --tokens <月用量> [--yes]  个人号自动化：最优组合 + 可自动步骤（免费额度领取/接入，默认 dry-run）',
      '  plan snapshot [--json]    价格快照元信息（as_of/平台数/资源包/节省计划/Token Plan 档位）',
      '  plan token [--platform X] [--model Y]  选 Token Plan：列出可订阅套餐、参考价和入口',
      '  referral list|open <id>    推荐配置：服务端签名校验后列出；open 需用户显式执行（不静默打开）',
      '  free inventory [--fuel-only] [--category 1,2,3] [--channel api|cli|mcp|bridge|notice] [--onboarding auto|extension|none] [--json]',
      '                            免费资源目录（data/free-resources.json）：--json 机器可读；过期条目带 stale 标记',
      '  web setup | web status   配置/查看本机 Tavily key（DPAPI 存储）与本月 credits 账本；key 不回显不打印',
      '  web search "<query>" [--max-results N] [--depth basic|advanced] [--topic news] [--days N] [--domains a,b]',
      '  web read <url> [<url>...] [--depth basic|advanced] [--max-chars N]',
      '  web research "<input>" --confirm  深研（Tavily Research，mini，4–110 credits）；必须显式 --confirm',
      '  free connect [--vendor x] [--all] [--from-vault] [--capture-only] [--dry-run] [--model M]',
      '                            领取后把免费 key 入 vault+tokenexchage 并上架；--dry-run 仅打印计划；--from-vault 用 vault 已有 key；--capture-only 用已显示 key 的当前页(仍会上架)；--model 指定上架的免费模型',
      '  article push csdn --file <md> [--publish] [--keep-tabs]',
      '                            用本机浏览器把文章推到 CSDN（默认存草稿）',
      '  article publish csdn|zhihu --article <draftId> [--keep-tabs]',
      '                            发布腿：弹页打开草稿，agent 点发布并核验公网 URL',
      '  article platforms [--refresh]',
      '                            列出 MCP 平台与浏览器当前登录账号',
      '  article login-all [--platforms a,b]',
      '                            每个平台开一个登录页（新标签），人工登录',
      '  article mcp-worker [--once] [--interval 15] [--base URL] [--auto-publish]',
      '                     [--account-ids acc2] [--no-open-drafts]',
      '                            非自动平台建完草稿会把页面打开，等人工点发布',
      '  article mark-published <jobId> --url <公网URL> [--note]',
      '                            人工发布后回填 publisher（drafted → published）',
      '                            轮询 publisher 的 MCP 渠道任务：默认只建草稿并回填链接',
      '                            token 只从 env 取：PUBLISHER_TOKEN / CSDN_PUBLISH_MCP_TOKEN',
      '  plugin guide csdn-sync    用浏览器卡片引导安装 CSDN 同步助手',
      '  shot                      截当前厂商控制台页面，保存 PNG 并给出路径',
      '  reload-ext                通知扩展 chrome.runtime.reload()（开发期热载）',
      '  csdn-config               把 env 里的 CSDN MCP token 下发给扩展并触发重连（不打印 token）',
      '  tabs                      列出厂商控制台标签页（含目标标记）',
      '  use-tab <tabId>           固定目标标签页（多开控制台时用）',
      '  vault-capture [--vendor X] [--profile P]  抓页面密钥直接写入 vault（不打印明文）',
      '  vault sync status         本机 vault 与 43 的差异（只比哈希，不显示值）',
      '  vault sync push [--overwrite] [--yes]   本机 → 43（默认 dry-run）',
      '  vault sync pull [--name X|--all] [--yes]  43 → 本机（显式，服务端审计只记 name）',
      '  vault-capture-regex --regex <正则> --name <VAULT项> [--env ENV]',
      '                            通用抓取：按正则从当前页面取密钥写 vault',
      '  npm capture               从当前页面抓 npm token 存 vault（不打印）',
      '  npm whoami                用 vault 里的 token 验证 npm 登录',
      '  npm publish [dir] [--tag] 用 vault 里的 token 发布（token 不进 argv/shell 历史）',
      '  release setup|login|plan|publish|status|ledger',
      '  release npm workflow|dispatch|verify|bootstrap',
      '  release channels discover|test',
      '                            软件发布：GitHub Release + npm(OIDC) + 企微/飞书公告',
      '  github capture            从当前页面抓 GitHub token 存 vault',
      '  github whoami             用 GITHUB_TOKEN 验证身份',
      '  github repo create <name> [--private]',
      '  github release <owner/repo> <tag> [--file <path>]...',
      '  vault-materialize --vendor X --profile P [--region R]',
      '                            vault → 厂商 CLI 物化（凭据不经过客户端进程）',
      '  vault-status --vendor X --profile P      看 vault 条目是否存在',
      '  vault-purge --vendor X                   清理物化缓存指引',
      '  vault-run --items A,B --cmd "<命令>"     用 vault 注入的凭据执行命令',
      '  model vendors [--all]     模型厂商目录（phase 3 BYOK；--all 含 UNVERIFIED）',
      '  model get --id <id>       单个模型厂商的接入事实',
      '  model key list [--all]      查询所有厂商的 key 是否已配置（不显示明文）',
      '  model key add --id <id> [--workspace-id W] [--region R] [--key-type paygo|coding]',
      '                            验证并保存模型 key（key 从 SRVPRICE_MODEL_KEY 或 stdin 读，不走 argv）',
      '  model key set --id <id> ...  add 的别名',
      '  model key status --id <id>  看 vault 里有没有该厂商的 key',
      '  model support [--profile publish|video] [--role R] [--json] [--refresh]  模型支持包：两条线各角色默认模型/兜底/可用性',
      '  gate [--id X] [--title T] "<说明>" [--timeout 秒]',
      '                            页面右下角弹人工门，CLI 阻塞等你点「我完成了」',
      '  voice "<text>" [--check]  edge-tts 播报（SAPI 仅兜底）；--check 看语音栈',
      '  listen --mic [--lang zh] [--max 30] [--silence 2000] [--text] [--device N] [--model base|small] [--debug]',
      '                            麦克风录音 + whisper 识别（说一句话，静默自动停）',
      '  listen --devices          列出麦克风（Python/sounddevice；退回 stream.exe）',
      '  listen --file <wav>       现成音频文件 → 文本（需 stt-set 配好模型）',
      '  stt-set --cli <exe> --model <bin>  写入本机语音识别配置（非密钥）',
      ''
    ].join('\n'));
    return 0;
  }

  // ── 一键安装 / 登录 / 运行时（npm 用户入口）──────────────────────────
  if (cmd === '_supervise') {
    const r = await supervisor.runForever({
      autoPublish: has('--auto-publish'),
      draftOnly: has('--draft-only'),
      noChrome: has('--no-chrome'),
      noOpenDrafts: has('--no-open-drafts'),
      platforms: val('--platforms', ''),
      accountIds: val('--account-ids', ''),
      nodeId: val('--node-id', ''),
      baseUrl: val('--base', ''),
      interval: val('--interval', '15'),
      all: has('--all'),
    });
    if (r && r.ok === false) out(r);
    return r && r.ok ? 0 : 7;
  }

  if (cmd === 'setup') {
    const r = setuplib.run({
      force: has('--force'),
      noSkill: has('--no-skill'),
      projectSkill: has('--project'),
    });
    out(r);
    return r.ok ? 0 : 5;
  }

  if (cmd === 'login') {
    const base = String(val('--base', 'https://pub.xgeo.asia'));
    // 默认：打开浏览器登录 srvprice.com，扩展把登录 Cookie 交给 CLI；
    // --srvprice 在终端输邮箱/密码；--local 用 GEO 本地账号；--tokenexchange 旧方式。
    const loginMode = has('--local') ? 'local'
      : (has('--tokenexchange') || has('--te') ? 'te'
        : (has('--srvprice') ? 'srvprice' : 'browser'));
    let token = '';
    if (has('--token')) {
      const tv = String(val('--token', ''));
      // --token - 或 --token（不带值）从 stdin 读，避免凭据出现在进程命令行
      token = tv && tv !== '-' ? tv : await askPassword('Token（不回显）: ');
      if (tv && tv !== '-') {
        console.error('提示：--token 的值会出现在进程命令行；建议改用 --token - 从 stdin 读取');
      }
    }
    let user = String(val('--user', ''));
    if (!token && loginMode === 'browser') {
      // 浏览器点击登录：打开 srvprice.com 登录页，扩展读 Cookie → 服务端换 publisher token。
      // ★ 首次（还没存过发布会话）默认打开「注册页」，没账号的新用户可当场注册；
      //   已登录过则打开登录页。两页底部互通。--register / --login 可强制。
      const firstTime = has('--register') || (!has('--login') && !secrets.getPublisherSession());
      const page = firstTime ? 'register' : 'login';
      const url = 'https://www.srvprice.com/' + page;
      const rt = userconfig.runtime();
      const bport = rt.bridge_port || cfg.defaultPort();
      const op = await bc.execStep({
        step_id: 'open_srvprice_login',
        do: { action: 'open', url, new_tab: true },
      }, 30000, { port: bport }).catch(() => null);
      if (!op || op.ok === false) {
        out({ ok: false, error: '本地桥不可用：先运行 srvprice-client up，再重试 login' });
        return 6;
      }
      if (firstTime) {
        console.error('已打开 srvprice.com 注册页：首次使用请填邮箱 + 密码（至少 8 位）→「注册并登录」；已有账号可切到登录页 https://www.srvprice.com/login 。完成后会自动继续…');
      } else {
        console.error('已打开 srvprice.com 登录页：请在浏览器里点登录（没有账号？页面底部「注册」）。完成后会自动继续…');
      }
      let cookie = '';
      const deadline = Date.now() + 300000;
      while (Date.now() < deadline) {
        const r = await bc.execStep({
          step_id: 'get_srvprice_cookie', do: { action: 'srvprice_session' },
        }, 20000, { port: bport }).catch(() => null);
        if (r && r.ok && r.detail && r.detail.cookie) { cookie = r.detail.cookie; break; }
        await new Promise((x) => setTimeout(x, 3000));
      }
      if (!cookie) {
        out({ ok: false, error: '5 分钟内没有检测到 srvprice.com 登录，请先在上面的页面完成登录' });
        return 7;
      }
      try {
        const r = await publisherlib.srvpriceSessionLogin(base, cookie);
        token = String(r.token || '');
        user = String(r.user_name || '');
        const es = await srvpriceSession.fromCookie(cookie);
        if (!es.ok) {
          console.error('警告：未能保存 srvprice 会话（营销额度不可用）：' + (es.error || 'unknown'));
        }
      } catch (e) {
        const status = Number(e.status) || 0;
        out({ ok: false, error: e.message, status });
        return 7;
      } finally {
        cookie = '';
      }
    }
    if (!token) {
      if (!user && loginMode === 'srvprice') {
        console.error('还没有账号？先打开 https://www.srvprice.com/register 注册（邮箱 + 密码至少 8 位），再回来输入；已有账号直接输入即可。');
      }
      if (!user) {
        user = await askLine(loginMode === 'te' ? 'TokenExchage 账号/邮箱: '
          : loginMode === 'local' ? 'GEO 账号: ' : 'srvprice.com 邮箱: ');
      }
      if (!user) { console.error('缺少账号'); return 2; }
      let pass = String(val('--password', ''));
      if (!pass || pass === '-') pass = await askPassword('密码（不回显）: ');
      if (!pass) { console.error('缺少密码'); return 2; }
      try {
        const r = loginMode === 'te' ? await publisherlib.login(base, user, pass)
          : loginMode === 'local' ? await publisherlib.localLogin(base, user, pass)
          : await publisherlib.srvpriceLogin(base, user, pass);
        token = String(r.token || '');
        user = String(r.user_name || user);
        if (loginMode === 'srvprice') {
          const es = await srvpriceSession.loginWithPassword(user, pass);
          if (!es.ok) {
            console.error('警告：srvprice 会话保存失败（营销额度不可用）：' + (es.error || 'unknown'));
          }
        }
      } catch (e) {
        const status = Number(e.status) || 0;
        const human = status === 403 ? [{
          id: 'ha_authorization_publisher', kind: 'authorization', platform: 'publisher',
          message: loginMode === 'local'
            ? 'GEO 账号不存在或已禁用，请联系管理员'
            : loginMode === 'te'
              ? '该账号未获发布控制台授权，请联系管理员加入 PUBLISHER_ALLOWED_LOGINS'
              : '该 srvprice 账号未被发布控制台放行',
          url: base + '/',
        }] : [];
        out({ ok: false, error: e.message, status, human_actions: human });
        return 7;
      }
    }
    let me = {};
    try { me = await publisherlib.me(base, token); }
    catch (e) { out({ ok: false, error: 'token 校验失败：' + e.message, status: e.status }); return 5; }
    const sess = {
      token,
      user_name: String(me.user_name || user || ''),
      expires_at: me.expires_at || null,
      base_url: base,
    };
    const w = secrets.setPublisherSession(sess);
    userconfig.save({ publisher: { base_url: base } });
    out({ ok: true, user_name: sess.user_name, expires_at: sess.expires_at, secure: w.secure,
      base_url: base, auth: me.auth || loginMode, role: me.role || null });
    return 0;
  }

  if (cmd === 'accounts') {
    // GEO 本地账号管理（管理员用）。srvprice 账号不在这里管。
    const sess = secrets.getPublisherSession();
    if (!sess) { out({ ok: false, error: '未登录：先 srvprice-client login' }); return 7; }
    const sub = String(args[1] || 'list');
    const user = String(val('--user', ''));
    const role = String(val('--role', 'editor'));
    try {
      if (sub === 'list') {
        const r = await publisherlib.adminListAccounts(sess.base_url, sess.token);
        out({ ok: true, accounts: r.accounts || [] });
        return 0;
      }
      if (sub === 'create') {
        if (!user) { console.error('用法：accounts create --user <name> [--role admin|editor]'); return 2; }
        let pass = String(val('--password', ''));
        if (!pass || pass === '-') pass = await askPassword('新账号密码（不回显，至少 8 位）: ');
        const r = await publisherlib.adminCreateAccount(sess.base_url, sess.token,
          { user_name: user, password: pass, role });
        out({ ok: true, account: r.account });
        return 0;
      }
      if (sub === 'disable' || sub === 'enable') {
        if (!user) { console.error('用法：accounts ' + sub + ' --user <name>'); return 2; }
        const r = await publisherlib.adminSetAccountDisabled(sess.base_url, sess.token,
          user, sub === 'disable');
        out({ ok: true, account: r.account });
        return 0;
      }
      if (sub === 'password') {
        if (!user) { console.error('用法：accounts password --user <name>'); return 2; }
        let pass = String(val('--password', ''));
        if (!pass || pass === '-') pass = await askPassword('新密码（不回显，至少 8 位）: ');
        const r = await publisherlib.adminResetAccountPassword(sess.base_url, sess.token, user, pass);
        out({ ok: true, account: r.account });
        return 0;
      }
      console.log('用法：accounts list|create|disable|enable|password [--user X] [--role admin|editor]');
      return 2;
    } catch (e) {
      out({ ok: false, error: e.message, status: e.status || 0 });
      return e.status === 403 ? 7 : 5;
    }
  }

  if (cmd === 'logout') {
    secrets.clearPublisherSession();
    srvpriceSession.clear();
    out({ ok: true });
    return 0;
  }

  if (cmd === 'up') {
    const opts = {
      autoPublish: has('--auto-publish'),
      draftOnly: has('--draft-only'),
      noChrome: has('--no-chrome'),
      noOpenDrafts: has('--no-open-drafts'),
      platforms: val('--platforms', ''),
      accountIds: val('--account-ids', ''),
      nodeId: val('--node-id', ''),
    };
    if (has('--foreground')) {
      const r = await supervisor.runForever(Object.assign({}, opts, { interval: val('--interval', '15') }));
      if (r && r.ok === false) out(r);
      return r && r.ok ? 0 : 7;
    }
    const r = await supervisor.start(opts);
    out(r);
    if (!r.ok && r.error === 'login_required') return 7;
    return r.ok ? 0 : 5;
  }

  if (cmd === 'down') {
    const r = await supervisor.stop({ all: has('--all') });
    out(r);
    return 0;
  }

  if (cmd === 'doctor') {
    const r = await supervisor.doctor({ fixSafe: has('--fix-safe') });
    try {
      const skill = skilllib.status({ project: has('--project') });
      let pkgVersion = '0.0.0';
      try { pkgVersion = require('../package.json').version; } catch (_) {}
      r.capabilities = { version: capabilities.version(), hash: capabilities.hash(),
                         count: capabilities.list().length };
      r.skill = skill;
      r.skill_current = !skill.installed ? null : skill.version === pkgVersion;
      if (skill.installed && !r.skill_current) {
        r.warnings = (r.warnings || []).concat(
          `SKILL 是 ${skill.version}，当前 client ${pkgVersion}：运行 srvprice-client init 更新`);
      }
    } catch (e) {
      // 诊断工具本身不许因为注册表缺失/损坏而整体崩掉。
      r.capabilities = { ok: false, error: String((e && e.message) || e).slice(0, 300) };
      r.warnings = (r.warnings || []).concat('能力注册表读取失败：data/capabilities.json');
    }
    out(r);
    return r.ok ? 0 : 5;
  }

  if (cmd === 'capabilities') {
    if (has('--json')) {
      out(Object.assign({}, capabilities.load(), { hash: capabilities.hash() }));
    } else {
      process.stdout.write(capabilities.mapText() + '\n');
    }
    return 0;
  }

  if (cmd === 'geo' && args[1] === 'report') {
    const georeport = require('../lib/georeport');
    const r = await georeport.report({
      slug: val('--slug', 'srvprice'),
      base: val('--base', ''),
      token: val('--token', ''),
      server: val('--server', 'mkt-ali'),
      outFile: val('--out', ''),
    });
    if (!r.ok) {
      process.stderr.write('geo report 失败：' + r.error + '\n');
      return 6;
    }
    if (has('--json')) out(r.summary);
    else process.stdout.write(r.text + '\n');
    if (r.outFile) process.stderr.write('已写入：' + r.outFile + '\n');
    return 0;
  }

  if (cmd === 'geo') {
    process.stderr.write('用法：srvprice-client geo report [--slug srvprice] [--json] [--out <file>]\n');
    return 2;
  }

  if (cmd === 'init') {
    const r = initlib.run({
      project: has('--project'), force: has('--force'),
      yes: has('--yes') || has('-y'),
    });
    out(r);
    return r.ok ? 0 : 5;
  }

  if (cmd === 'mcp' && args[1] === 'serve') {
    return require('../lib/mcp_server').serve();
  }

  if (cmd === 'marketing' && args[1] === 'run') {
    const marketing = require('../lib/marketing');
    const r = await marketing.run({
      resume: val('--resume', ''),
      product: val('--product', ''),
      audience: val('--audience', ''),
      platforms: val('--platforms', ''),
      file: val('--file', ''),
      body: val('--body', ''),
      images: val('--images', ''),
      coverUrl: val('--cover-url', ''),
      new: has('--new') || has('--generate'),
      draftCmd: (has('--new') || has('--generate'))
        ? (val('--draft-cmd', '') || process.env.SRVPRICE_GENERATE_CMD || '')
        : '',
      draftOnly: has('--draft-only') ? true : (has('--publish') ? false : undefined),
      confirm: has('--confirm'),
      accountId: val('--account-id', ''),
      waitTimeout: val('--wait-timeout', '600'),
    });
    out(r);
    if (r.status === 'done') return 0;
    if (r.status === 'needs_input') return 2;
    if (r.status === 'needs_human') return 7;
    return 6;
  }

  if (cmd === 'marketing' && args[1] === 'status') {
    out(require('../lib/marketing').listRuns());
    return 0;
  }

  if (cmd === 'marketing' && args[1] === 'settings') {
    const st = require('../lib/marketing_config').status();
    try {
      st.entitlement = await require('../lib/marketing_api').entitlement();
    } catch (e) {
      st.entitlement = { ok: false, error: e.message };
    }
    out(st);
    return 0;
  }

  if (cmd === 'marketing' && args[1] === 'setup') {
    const mc = require('../lib/marketing_config');
    try {
      const llmKey = await askPassword('写作模型 key（不回显，回车保持现有）: ');
      const imgKey = await askPassword('生图 key（不回显，回车保持现有）: ');
      if (llmKey) {
        mc.setLlm({ key: llmKey, base_url: val('--llm-base', ''), model: val('--llm-model', '') });
      }
      if (imgKey) {
        mc.setImage({ key: imgKey, api_base: val('--image-base', '') });
      }
      const st = mc.status();
      if (!st.llm.configured && !st.image.configured) {
        out({ ok: false, error: '两个 key 都没有配置' });
        return 2;
      }
      out({ ok: true, settings: st });
      return 0;
    } catch (e) {
      out({ ok: false, error: e.message });
      return 5;
    }
  }

  if (cmd === 'marketing' && args[1] === 'demo') {
    const cap = capabilities.get('marketing.publish');
    if (!cap) {
      out({ ok: false, error: '能力注册表里没有 marketing.publish（data/capabilities.json 损坏或过期）' });
      return 5;
    }
    const pipe = require('../lib/pipeline').loadMarketing();
    const plan = (pipe.steps || []).map((s) => ({
      step: s.id,
      kind: s.kind,
      status: s.kind === 'human_gate' ? 'human_gate'
        : (s.id === 'intake' ? 'needs_input' : 'planned'),
      ...(s.gate ? { gate: s.gate } : {}),
      ...(s.mode ? { mode: s.mode } : {}),
      ...(s.needs ? { needs: s.needs } : {}),
    }));
    out({
      ok: true,
      mode: 'demo',
      note: '试跑：不登录、不真发。真实发布会弹平台登录页，最终发布前由你确认。',
      capability: cap,
      plan,
      try: 'srvprice-client marketing run --product "产品" --audience "读者" --platforms zhihu,csdn --file <article.md> --confirm',
    });
    return 0;
  }

  if (cmd === 'publish') {
    const file = val('--file');
    if (!file) {
      console.log('用法：publish --file <article.md> [--platforms a,b] [--account-id X] [--draft-only] [--wait] [--wait-timeout 600]');
      return 2;
    }
    const conf = userconfig.ensure();
    const session = secrets.getPublisherSession();
    if (!session) {
      out({
        ok: false, error: 'login_required',
        human_actions: [{
          id: 'ha_login_publisher', kind: 'login', platform: 'publisher',
          message: '先运行 srvprice-client login',
          url: conf.publisher.base_url + '/',
        }],
      });
      return 7;
    }
    let art;
    try {
      art = articlefile.load(file, { platforms: val('--platforms', '') });
    } catch (e) {
      out({ ok: false, error: e.message });
      return 2;
    }
    if (!art.targets.length) {
      const matrix = formats.matrix().platforms || {};
      art.targets = Object.entries(matrix).filter(([, v]) => v.mcp_route).map(([k]) => k);
    }
    if (has('--platforms')) art.targets = String(val('--platforms'))
      .split(',').map((s) => s.trim()).filter(Boolean);
    const accountId = String(val('--account-id', art.account_id || 'default'));
    const meta = Object.assign({}, art.meta);
    if (val('--tags', '')) meta.tags = String(val('--tags')).split(',').map((x) => x.trim()).filter(Boolean);
    if (val('--category', '')) meta.category = String(val('--category'));
    if (val('--cover', '')) art.cover_url = String(val('--cover'));
    if (has('--draft-only')) meta.draft_only = true;
    let created;
    try {
      created = await publisherlib.createArticle(session.base_url, session.token, {
        title: art.title,
        body_md: art.body_md,
        targets: art.targets,
        account_id: accountId,
        cover_url: art.cover_url,
        source: 'srvprice-client',
        enqueue: !has('--no-enqueue'),
        meta,
      });
    } catch (e) {
      out({ ok: false, error: e.message, status: e.status, human_actions: e.status === 403 ? [{
        id: 'ha_authorization_publish', kind: 'authorization', platform: 'publisher',
        message: '账号无发布权限或需要管理员放行', url: session.base_url + '/',
      }] : [] });
      return 5;
    }
    const article = created.article || {};
    let jobs = created.jobs || created.existing_jobs || [];
    const jobIds = new Set(jobs.map((j) => j.id));
    const terminal = new Set(['published', 'drafted', 'failed', 'needs_human', 'cancelled']);
    if (has('--wait') && jobIds.size) {
      const timeoutMs = Math.max(30, Number(val('--wait-timeout', '600'))) * 1000;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        let all;
        try { all = await publisherlib.listJobs(session.base_url, session.token, { limit: 200 }); }
        catch (_) { all = []; }
        const rows = Array.isArray(all) ? all : (all.jobs || []);
        const mine = rows.filter((j) => jobIds.has(j.id));
        if (mine.length) jobs = mine;
        if (jobs.length && jobs.every((j) => terminal.has(j.status))) break;
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    const platformConfs = {};
    for (const [id, v] of Object.entries(formats.matrix().platforms || {})) {
      platformConfs[id] = { name: v.name, login_url: v.login_url };
    }
    const humanActions = humana.fromJobs(jobs.filter((j) => j.status === 'needs_human'), platformConfs);
    const summary = jobs.map((j) => ({
      id: j.id, platform: j.platform, status: j.status,
      url: (j.raw && (j.raw.publishedUrl || j.raw.draftUrl)) || j.url || null,
      note: j.note || null,
    }));
    const failed = summary.filter((j) => j.status === 'failed');
    const ok = jobs.length > 0 && !failed.length && !humanActions.length;
    out({
      ok,
      article_id: article.id || null,
      duplicate: !!created.duplicate,
      jobs: summary,
      skipped: created.skipped || [],
      skip_reasons: created.skip_reasons || [],
      warnings: art.warnings || [],
      human_actions: humanActions,
    });
    if (humanActions.length) return 7;
    return ok ? 0 : (failed.length ? 6 : 5);
  }

  if (cmd === 'chrome') {
    const conf = userconfig.ensure();
    const rt = userconfig.runtime();
    const extDir = path.join(userconfig.home(), 'extension');
    const ext = fs.existsSync(path.join(extDir, 'manifest.json')) ? extDir : null;
    if (!ext) { out({ ok: false, error: '扩展未安装：先运行 setup' }); return 5; }
    if (has('--verify')) {
      const port = rt.debug_port || conf.chrome.debug_port || 9222;
      const v = await chrome.verify(port, { waitMs: 1500, extensionDir: ext });
      let installed = v.extension_loaded;
      if (v.running && !installed) {
        const inst = await chrome.ensureUnpacked(port, ext);
        installed = !!inst.ok;
        if (inst.ok) userconfig.setRuntime({ extension_id: inst.id });
      }
      out({ ok: v.running && installed, debug_port: port, chrome: v });
      return v.running && installed ? 0 : 5;
    }
    if (has('--restart') && rt.chrome_pids && rt.chrome_pids.length) {
      chrome.stop({ pids: rt.chrome_pids });
    }
    const debugPort = await ports.findFreePort(chrome.debugPortCandidates(rt.debug_port), 0);
    const r = chrome.launch({
      exe: conf.chrome.exe, profileDir: conf.chrome.profile_dir || path.join(userconfig.home(), 'chrome-profile'),
      debugPort, url: val('--url', 'about:blank'),
    });
    await chrome.waitDebug(debugPort, 20000);
    const inst = await chrome.ensureUnpacked(debugPort, ext);
    if (inst.ok && rt.bridge_port) {
      await chrome.provisionExtension(debugPort, inst.id,
        { token: cfg.readToken(), port: rt.bridge_port });
    }
    const v = await chrome.verify(debugPort, { waitMs: 20000, extensionDir: ext });
    userconfig.setRuntime({
      debug_port: debugPort, chrome_pids: r.pid ? [r.pid] : [],
      extension_id: v.extension_id || (inst && inst.id) || null,
    });
    out({ ok: v.extension_loaded, debug_port: debugPort, chrome: v, pid: r.pid, install: inst });
    return v.extension_loaded ? 0 : 5;
  }

  if (cmd === 'mcp') {
    const conf = userconfig.ensure();
    const token = secrets.getMcpToken();
    const rt = userconfig.runtime();
    const port = rt.mcp_port || (conf.mcp.ports && conf.mcp.ports[0]) || 3721;
    const s = token ? await ports.httpJson(`http://127.0.0.1:${port}/mcp-bridge/status`, { token, timeoutMs: 1500 }) : null;
    out({ ok: !!(s && s.ok), port, up: !!(s && s.ok), connected: !!(s && s.json && s.json.connected),
      hint: s && s.ok ? undefined : '运行 srvprice-client up 自动拉起 MCP' });
    return s && s.ok ? 0 : 5;
  }

  if (cmd === 'skill' && args[1] === 'install') {
    const r = skilllib.install({ project: has('--project'), force: has('--force') });
    out(r);
    return r.ok ? 0 : 5;
  }

  if (cmd === 'start') {
    const token = cfg.ensureToken();
    const port = Number(val('--port', cfg.defaultPort()));
    const bridge = await createBridge({ port, token, log: (m) => console.log(`[bridge] ${m}`) });
    state.writeState({ bridge: { port: bridge.port, started_at: new Date().toISOString() } });
    const pairUrl = `http://127.0.0.1:${bridge.port}/pair`;
    console.log('');
    console.log('本地桥已就绪。');
    console.log(`  配对页：${pairUrl}   ← 在浏览器打开即可自动配对（不用手输 token）`);
    console.log(`  token 文件：${cfg.tokenFile()}（备用）`);
    if (has('--pair') || has('--open-pair')) {
      try {
        if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', pairUrl], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      } catch (_) {}
    }
    if (!has('--no-watch')) {
      try {
        const extDir = path.join(__dirname, '..', 'extension');
        let timer = null;
        const trigger = () => {
          clearTimeout(timer);
          timer = setTimeout(() => { bridge.reloadExtension(); }, 800);
        };
        fs.watch(extDir, { recursive: true }, (evt, fn) => {
          if (!fn || /\.(js|json|html)$/.test(String(fn))) trigger();
        });
        console.log('  扩展热载：监听 extension/ 改动后自动 reload（--no-watch 关闭）');
      } catch (e) {
        console.log('  扩展热载不可用：' + e.message);
      }
    }
    console.log('');
    const shutdown = async () => {
      state.appendEvent({ type: 'bridge_stop' });
      await bridge.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    await new Promise(() => {}); // 常驻
    return 0;
  }

  if (cmd === 'status') {
    // --json：给 skill / 外部编排用的稳定契约（服务/平台/任务/human_actions）
    if (has('--json') || has('--supervisor')) {
      const s = await supervisor.snapshot();
      out(s);
      return s.ok ? 0 : 5;
    }
    const flows = loadFlows(cfg.flowsDir());
    out({
      app_dir: cfg.appDir(),
      token_file: cfg.tokenFile(),
      token_exists: !!cfg.readToken(),
      port: cfg.defaultPort(),
      cli: cfg.defaultCli(),
      flows_dir: cfg.flowsDir(),
      flows: flows.map((f) => ({
        file: path.basename(f.file),
        id: f.flow && f.flow.id,
        version: f.flow && f.flow.version,
        status: f.flow && f.flow.status,
        steps: f.flow && Array.isArray(f.flow.steps) ? f.flow.steps.length : 0,
        errors: f.errors
      }))
    });
    return 0;
  }

  if (cmd === 'token') {
    const t = cfg.readToken();
    if (!t) {
      console.log('还没有 token：先运行 start');
      return 1;
    }
    console.log(has('--show') ? t : `${t.slice(0, 6)}…${t.slice(-4)}（--show 看完整）`);
    return 0;
  }

  if (cmd === 'vault-capture') {
    // 抓当前页面上的厂商密钥并直接写入本地 vault（不打印明文）
    const vendor = String(val('--vendor', 'volcengine')).toLowerCase();
    const profile = String(val('--profile', 'muse-readonly-test'));
    const fieldMap = {
      volcengine: [
        { name: 'ak', matcher: { label: 'AccessKeyId', id_hint: 'AccessKeyId' } },
        { name: 'sk', matcher: { label: 'SecretAccessKey', id_hint: 'SecretAccessKey' } }
      ],
      aliyun: [
        { name: 'ak', matcher: { label: 'AccessKeyId', id_hint: 'AccessKeyId' } },
        { name: 'sk', matcher: { label: 'AccessKeySecret', id_hint: 'AccessKeySecret' } }
      ],
      tencent: [
        { name: 'ak', matcher: { label: 'SecretId', id_hint: 'SecretId' } },
        { name: 'sk', matcher: { label: 'SecretKey', id_hint: 'SecretKey' } }
      ],
      baidu: [
        { name: 'ak', matcher: { label: 'AccessKeyId', id_hint: 'AccessKey' } },
        { name: 'sk', matcher: { label: 'SecretAccessKey', id_hint: 'SecretAccessKey' } }
      ]
    };
    // 单令牌厂商（2026-11-20）：token 只显示一次且多为纯文本，按正则从页面文本里取
    const singleToken = {
      doctl: 'dop_v1_[A-Za-z0-9]{10,}',   // DigitalOcean PAT 前缀 dop_v1_
      hcloud: '[A-Za-z0-9]{64}',          // Hetzner token 固定 64 位（CLI 会校验长度）
      linode: '[A-Za-z0-9]{64}',          // Linode PAT
      vultr: '[A-Z0-9]{36}'               // Vultr API key：36 位大写字母数字（2026-11-20 真机）
    };
    const fields = fieldMap[vendor];
    if (!fields && !singleToken[vendor]) {
      console.log('用法：vault-capture --vendor volcengine|aliyun|tencent|baidu|doctl|hcloud|linode --profile <name>');
      return 2;
    }
    const P = vendor.toUpperCase();
    const slug = profile.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    if (singleToken[vendor]) {
      const r = await daemonPost('/capture-vault', {
        mode: 'regex',
        regex: singleToken[vendor],
        items: [{ field: 'token', name: `${P}_${slug}_TOKEN`, env: `SRVPRICE_${P}_TOKEN` }],
        reason: 'srvprice client 按用户要求把厂商只读密钥存入 vault'
      }, 30000);
      out(r);
      return r.ok ? 0 : 6;
    }
    const items = [
      { field: 'ak', name: `${P}_${slug}_AK`, env: `SRVPRICE_${P}_ACCESS_KEY` },
      { field: 'sk', name: `${P}_${slug}_SK`, env: `SRVPRICE_${P}_SECRET_KEY` }
    ];
    const r = await daemonPost('/capture-vault', {
      fields, items,
      reason: 'srvprice client 按用户要求把厂商只读密钥存入 vault'
    }, 30000);
    out(r);
    return r.ok ? 0 : 6;
  }

  if (cmd === 'vault-capture-dialog') {
    const vendor = String(val('--vendor', 'aliyun')).toLowerCase();
    const profile = String(val('--profile', 'muse-readonly-demo'));
    const akLabel = String(val('--ak-label', 'AccessKey ID'));
    const skLabel = String(val('--sk-label', 'AccessKey Secret'));
    const P = vendor.toUpperCase();
    const slug = profile.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    const r = await daemonPost('/capture-vault', {
      mode: 'dialog',
      ak_label: akLabel, sk_label: skLabel,
      items: [
        { field: 'ak', name: `${P}_${slug}_AK`, env: `SRVPRICE_${P}_ACCESS_KEY` },
        { field: 'sk', name: `${P}_${slug}_SK`, env: `SRVPRICE_${P}_SECRET_KEY` }
      ],
      reason: 'srvprice client 按用户要求把厂商只读密钥存入 vault'
    }, 30000);
    out(r);
    return r.ok ? 0 : 6;
  }

  if (cmd === 'vault-run') {
    // 用 vault 注入的凭据执行任意命令（如西部数码：无 CLI，直接跑 srvprice host list）
    const items = String(val('--items', ''));
    const command = String(val('--cmd', ''));
    if (!items || !command) {
      console.log('用法：vault-run --items A,B --cmd "<命令>"');
      return 2;
    }
    const { spawnSync } = require('child_process');
    const r = spawnSync(process.execPath, [vaultlib.vaultCli(), 'run', items, command],
      { encoding: 'utf8', timeout: 180000 });
    process.stdout.write(r.stdout || '');
    process.stderr.write(r.stderr || '');
    return r.status === null ? 1 : r.status;
  }

  if (cmd === 'vault-materialize') {
    const vendor = String(val('--vendor', ''));
    const profile = String(val('--profile', 'default'));
    const region = String(val('--region', ''));
    if (!vendor) {
      console.log('用法：vault-materialize --vendor volcengine|aliyun|tencent|baidu|doctl|hcloud|linode --profile P [--region R]');
      return 2;
    }
    const r = vaultlib.materialize(vendor, profile, region);
    out(r);
    return r.ok ? 0 : 6;
  }

  if (cmd === 'vault-status') {
    const vendor = String(val('--vendor', ''));
    const profile = String(val('--profile', 'default'));
    if (!vendor) {
      console.log('用法：vault-status --vendor X --profile P');
      return 2;
    }
    out(vaultlib.status(vendor, profile));
    return 0;
  }

  if (cmd === 'vault-purge') {
    const vendor = String(val('--vendor', ''));
    if (!vendor) {
      console.log('用法：vault-purge --vendor X（只给清理指引，不删除）');
      return 2;
    }
    out(vaultlib.purgeInfo(vendor));
    return 0;
  }

  if (cmd === 'vault-capture-regex') {
    // 通用：按正则从当前页面取一次性密钥，直接写 vault（不回传、不打印明文）
    const regex = String(val('--regex', ''));
    const name = String(val('--name', ''));
    const env = String(val('--env', name));
    const mode = String(val('--mode', 'text')) === 'input' ? 'input_regex' : 'regex';
    if (!regex || !name) {
      console.log('用法：vault-capture-regex --regex <正则> --name <VAULT项> [--env ENV] [--mode text|input]');
      return 2;
    }
    const r = await daemonPost('/capture-vault', {
      mode,
      regex,
      items: [{ field: 'token', name, env }],
      reason: 'srvprice client 按用户要求把页面密钥存入 vault'
    }, 30000);
    out(r);
    return r.ok ? 0 : 6;
  }

  // ---- vault sync：本机为真源，43 只做服务器注入 ----
  if (cmd === 'vault' && args[1] === 'sync') {
    const sub = args[2] || 'status';
    const yes = has('--yes');
    const overwrite = has('--overwrite');
    const os = require('os');
    let remote = null;
    try {
      remote = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.srv', 'remote.json'), 'utf8'));
    } catch (_) { /* 未配置远端 */ }
    if (!remote || !remote.apiUrl) {
      console.error('读不到 ~/.srv/remote.json（远端未配置）');
      return 2;
    }
    const remoteCall = (method, pathname) => new Promise((resolve) => {
      const url = new URL(pathname, remote.apiUrl);
      const req = http.request({
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method,
        timeout: 30000,
        headers: { authorization: 'Bearer ' + remote.token }
      }, (res) => {
        let b = '';
        res.on('data', (d) => { b += d; });
        res.on('end', () => {
          let j = null;
          try { j = JSON.parse(b); } catch (_) { /* 非 JSON */ }
          resolve({ status: res.statusCode, json: j });
        });
      });
      req.on('error', (e) => resolve({ status: 0, error: e.message }));
      req.on('timeout', () => { req.destroy(); resolve({ status: 0, error: 'timeout' }); });
      req.end();
    });

    const localItems = vaultlib.listItems();
    const byName = new Map(localItems.map((i) => [i.name, i]));
    const envNameOf = (it) => it.env_name || it.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    const r = await remoteCall('GET', '/api/vault/hashes');
    if (r.status !== 200 || !Array.isArray(r.json && r.json.items)) {
      console.error('拉远端哈希失败：' + (r.error || 'HTTP ' + r.status));
      return 6;
    }
    const remoteMap = new Map(r.json.items.map((i) => [i.name, i]));
    const hashJs = path.join(__dirname, '..', 'tools', 'vault-hash.js');
    const classify = [];
    for (const it of localItems) {
      const rem = remoteMap.get(it.name);
      // server 类型存的是 SSH 资料，不是 env 密钥：不比哈希、不自动推送
      if (it.type === 'server') {
        classify.push({ name: it.name, state: 'server' });
        continue;
      }
      // 先算本机哈希：空值（占位条目）不参与同步
      const h = spawnSync(process.execPath,
        [vaultlib.vaultCli(), 'run', it.name, `node "${hashJs}" ${envNameOf(it)}`],
        { encoding: 'utf8', windowsHide: true, timeout: 30000 });
      const localHash = String(h.stdout || '').trim();
      if (!localHash) { classify.push({ name: it.name, state: 'local-empty' }); continue; }
      if (!rem) { classify.push({ name: it.name, state: 'only-local' }); continue; }
      if (rem.type === 'server') {
        classify.push({ name: it.name, state: 'server' });
        continue;
      }
      if (rem.secret_sha == null) { classify.push({ name: it.name, state: 'no-remote-secret' }); continue; }
      classify.push({ name: it.name, state: localHash === rem.secret_sha ? 'same' : 'conflict' });
    }
    for (const [name] of remoteMap) {
      if (!byName.has(name)) classify.push({ name, state: 'only-remote' });
    }
    const counts = classify.reduce((a, c) => { a[c.state] = (a[c.state] || 0) + 1; return a; }, {});

    if (sub === 'status') {
      out({ local: localItems.length, remote: remoteMap.size, counts, items: classify });
      return 0;
    }

    if (sub === 'push') {
      const pushJs = path.join(__dirname, '..', 'tools', 'vault-push.js');
      const plan = classify.filter((c) => c.state === 'only-local' || (c.state === 'conflict' && overwrite));
      const conflicts = classify.filter((c) => c.state === 'conflict');
      if (!yes) {
        out({ dry_run: true, push: plan.map((c) => c.name), conflicts: conflicts.map((c) => c.name) });
        return 0;
      }
      const results = [];
      for (const c of plan) {
        const it = byName.get(c.name);
        const h = spawnSync(process.execPath,
          [vaultlib.vaultCli(), 'run', it.name,
            `node "${pushJs}" ${it.name} ${it.type || 'password'} ${envNameOf(it)}`],
          { encoding: 'utf8', windowsHide: true, timeout: 60000 });
        let line = String(h.stdout || '').trim().split('\n').pop();
        let j = null;
        try { j = JSON.parse(line); } catch (_) { /* 解析失败给个兜底 */ }
        results.push(j || { name: c.name, ok: false, error: String(h.stderr || '').slice(0, 120) });
      }
      out({
        pushed: results.filter((x) => x.ok).length,
        failed: results.filter((x) => !x.ok).length,
        skipped_conflicts: overwrite ? 0 : conflicts.length,
        results
      });
      return results.some((x) => !x.ok) ? 5 : 0;
    }

    if (sub === 'pull') {
      const only = val('--name');
      const plan = classify.filter((c) => c.state === 'only-remote' ||
        (only && c.name === only) ||
        (has('--all') && c.state !== 'same'));
      if (!yes) {
        out({ dry_run: true, pull: plan.map((c) => c.name) });
        return 0;
      }
      const pullJs = path.join(__dirname, '..', 'tools', 'vault-pull.js');
      const results = [];
      for (const c of plan) {
        const rem = remoteMap.get(c.name);
        const h = spawnSync(process.execPath,
          [pullJs, c.name, (rem && rem.type) || 'password', ''],
          { encoding: 'utf8', windowsHide: true, timeout: 60000 });
        let line = String(h.stdout || '').trim().split('\n').pop();
        let j = null;
        try { j = JSON.parse(line); } catch (_) { /* 解析失败给个兜底 */ }
        results.push(j || { name: c.name, ok: false, error: String(h.stderr || '').slice(0, 120) });
      }
      out({
        pulled: results.filter((x) => x.ok).length,
        failed: results.filter((x) => !x.ok).length,
        results
      });
      return results.some((x) => !x.ok) ? 5 : 0;
    }

    console.log('用法：vault sync status | vault sync push [--overwrite] [--yes] | vault sync pull [--name X|--all] [--yes]');
    return 2;
  }

  // ---- github（自用发布通道）：token 只进 vault，运行时注入 ----
  if (cmd === 'github' || cmd === 'gh') {
    const sub = args[1];
    const token = process.env.GITHUB_TOKEN || '';
    if (sub === 'capture') {
      const r = await daemonPost('/capture-vault', {
        mode: 'input_regex',
        regex: val('--regex', 'github_pat_[A-Za-z0-9_]{20,}|ghp_[A-Za-z0-9]{30,}'),
        items: [{ field: 'token', name: 'GITHUB_TOKEN', env: 'GITHUB_TOKEN' }],
        reason: 'srvprice client：按用户要求把 GitHub token 存入 vault'
      }, 30000);
      out(r);
      return r.ok ? 0 : 6;
    }
    const api = async (method, pathname, body) => {
      const res = await fetch('https://api.github.com' + pathname, {
        method,
        headers: Object.assign({
          authorization: 'Bearer ' + token,
          accept: 'application/vnd.github+json',
          'user-agent': 'srvprice-client'
        }, body ? { 'content-type': 'application/json' } : {}),
        body: body ? JSON.stringify(body) : undefined
      });
      let j = null;
      try { j = await res.json(); } catch (_) { /* 非 JSON */ }
      return { status: res.status, json: j };
    };
    if (!token) {
      console.error('没有 GITHUB_TOKEN：用 `vault-cli run GITHUB_TOKEN "node bin/srvprice-client.js github ..."`，或先 github capture');
      return 2;
    }
    if (sub === 'whoami') {
      const r = await api('GET', '/user');
      out({ ok: r.status === 200, login: r.json && r.json.login, status: r.status });
      return r.status === 200 ? 0 : 5;
    }
    if (sub === 'repo' && args[2] === 'create') {
      const name = args[3];
      if (!name) { console.log('用法：github repo create <name> [--private]'); return 2; }
      const r = await api('POST', '/user/repos', { name, private: has('--private') });
      out({
        ok: r.status === 201,
        repo: r.json && r.json.full_name,
        url: r.json && r.json.html_url,
        status: r.status,
        error: r.json && r.json.message
      });
      return r.status === 201 ? 0 : 5;
    }
    if (sub === 'release') {
      const repo = args[2];
      const tag = args[3];
      if (!repo || !tag) {
        console.log('用法：github release <owner/repo> <tag> [--name N] [--body B] [--file <path>]...');
        return 2;
      }
      const r = await api('POST', `/repos/${repo}/releases`, {
        tag_name: tag, name: val('--name', tag), body: String(val('--body', ''))
      });
      if (r.status !== 201) {
        out({ ok: false, error: r.json && r.json.message, status: r.status });
        return 5;
      }
      const upload = String((r.json && r.json.upload_url) || '').replace(/\{\?name,label\}/, '');
      const assets = [];
      for (const f of vals('--file')) {
        if (!fs.existsSync(f)) { assets.push({ file: f, ok: false, error: 'not found' }); continue; }
        const res = await fetch(upload + '?name=' + encodeURIComponent(path.basename(f)), {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + token,
            'content-type': inferContentType(f),
            'user-agent': 'srvprice-client'
          },
          body: fs.readFileSync(f)
        });
        let j = null;
        try { j = await res.json(); } catch (_) { /* 非 JSON */ }
        assets.push({ file: path.basename(f), ok: res.status === 201, error: res.status === 201 ? null : (j && j.message) });
      }
      out({ ok: true, tag, url: r.json && r.json.html_url, assets });
      return assets.some((a) => !a.ok) ? 5 : 0;
    }
    console.log('用法：github capture | github whoami | github repo create <name> [--private] | github release <owner/repo> <tag> [--file <path>]...');
    return 2;
  }

  // ---- npm（自用发布通道）：token 只进 vault，运行时注入 ----
  if (cmd === 'npm') {
    const sub = args[1];
    const REG = 'npm_[A-Za-z0-9]{30,}';
    const tokenRef = process.platform === 'win32' ? '%NPM_TOKEN%' : '$NPM_TOKEN';
    const regFlag = '--//registry.npmjs.org/:_authToken=' + tokenRef;
    const viaVault = (inner, cwd) => {
      const r = spawnSync(process.execPath, [vaultlib.vaultCli(), 'run', 'NPM_TOKEN', inner],
        { cwd: cwd || process.cwd(), stdio: 'inherit', windowsHide: true, timeout: 300000 });
      return r.status == null ? 1 : r.status;
    };
    if (sub === 'capture') {
      const r = await daemonPost('/capture-vault', {
        mode: 'input_regex',
        regex: val('--regex', REG),
        items: [{ field: 'token', name: 'NPM_TOKEN', env: 'NPM_TOKEN' }],
        reason: 'srvprice client：按用户要求在浏览器里生成 npm token 后直接存入 vault'
      }, 30000);
      out(r);
      return r.ok ? 0 : 6;
    }
    if (sub === 'whoami') {
      return viaVault('npm whoami --registry=https://registry.npmjs.org ' + regFlag);
    }
    if (sub === 'publish') {
      const dir = path.resolve(val('--dir', args[2] && !String(args[2]).startsWith('--') ? args[2] : process.cwd()));
      if (!fs.existsSync(path.join(dir, 'package.json'))) {
        console.log('没有找到 package.json：' + dir);
        return 4;
      }
      const tags = has('--tag') ? ' --tag ' + val('--tag') : '';
      return viaVault('npm publish --access public --registry=https://registry.npmjs.org ' + regFlag + tags, dir);
    }
    console.log('用法：npm capture [--regex R] | npm whoami | npm publish [dir] [--tag T]');
    return 2;
  }

  // ---- 软件发布：GitHub Release + npm(OIDC) + 企业微信/飞书 ----
  if (cmd === 'release') {
    const sub = args[1];
    const common = {
      cwd: process.cwd(),
      configPath: val('--config', ''),
      repo: val('--repo', ''),
      workdir: val('--workdir', ''),
      repoRoot: val('--repo-root', ''),
      artifact: val('--artifact', ''),
      version: val('--version', ''),
      tag: val('--tag', ''),
      files: vals('--file'),
      notes: val('--notes', ''),
      notesFile: val('--notes-file', ''),
      only: val('--only', ''),
      skip: val('--skip', ''),
      yes: has('--yes'),
      replaceAssets: has('--replace-assets'),
      announcePartial: has('--announce-partial'),
      argv: process.argv.slice(2),
    };

    if (sub === 'setup') {
      const overrides = {};
      if (val('--repo', '')) overrides.repo = val('--repo', '');
      if (val('--artifact', '')) overrides.artifact = { path: val('--artifact', '') };
      if (val('--feishu-chat', '')) overrides.channels = { feishu: { chat_id: val('--feishu-chat', '') } };
      if (val('--github-client-id', '')) overrides.oauth = { client_id: val('--github-client-id', '') };
      const cfg = releaseConfig.load({ cwd: process.cwd(), configPath: val('--config', ''), overrides });
      const file = path.join(process.cwd(), 'release.json');
      if (has('--write')) {
        const doc = {
          schema_version: cfg.schema_version,
          repo: cfg.repo,
          artifact: cfg.artifact,
          github: cfg.github,
          npm: cfg.npm,
          channels: cfg.channels,
          oauth: cfg.oauth,
          policy: cfg.policy,
        };
        fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n');
      }
      const channels = releaseConfig.enabledChannels(cfg);
      out({
        ok: true,
        release_json: has('--write') ? file : null,
        config: cfg,
        vault_items: releaseCreds.checkItems(release.requiredItems(cfg, channels)),
      });
      return 0;
    }

    if (sub === 'login') {
      if (has('--whoami')) {
        const token = process.env.GITHUB_RELEASE_TOKEN || '';
        if (!token) { console.log('缺少 GITHUB_RELEASE_TOKEN'); return 6; }
        const client = releaseGithub.createClient({ token });
        const r = await client.whoami();
        out({ ok: r.status === 200, login: r.json && r.json.login, status: r.status });
        return r.status === 200 ? 0 : 5;
      }
      if (has('--status')) {
        const st = releaseCreds.checkItems([releaseCreds.ITEMS.githubToken])[0];
        if (!st.exists) { out({ ok: false, exists: false, item: st.name }); return 4; }
        const cmd = `"${process.execPath}" "${process.argv[1]}" release login --whoami`;
        const r = spawnSync(process.execPath, [vaultlib.vaultCli(), 'run', st.name, cmd], { encoding: 'utf8', windowsHide: true });
        const line = String(r.stdout || '').split(/\r?\n/).filter((x) => x.trim().startsWith('{')).pop();
        let body = {};
        try { body = JSON.parse(line || '{}'); } catch (_) {}
        out(Object.assign({ ok: r.status === 0, item: st.name }, body));
        return r.status === 0 ? 0 : 5;
      }
      const r = await release.login({
        clientId: val('--client-id', ''),
        scopes: val('--scope', 'repo'),
        onCode: (c) => {
          console.log(`在浏览器打开 ${c.verificationUri}，输入代码：${c.userCode}（有效期 ${Math.round(c.expiresIn / 60)} 分钟）`);
        },
      });
      out(r);
      return r.ok ? 0 : (r.code || 5);
    }

    if (sub === 'plan') {
      const p = release.buildPlan(common);
      out(p);
      return p.ok ? 0 : 4;
    }

    if (sub === 'publish') {
      const r = await release.publish(common);
      // materialize 成功时子进程已经输出了完整结果，父进程不再重复打印。
      if (!(r && r.delegated && r.ok)) out(r);
      if (r.code === 7) console.error('当前为 dry-run：确认无误后加 --yes 执行发布。');
      return r.ok ? 0 : (r.code || 5);
    }

    if (sub === 'status') {
      const r = release.status({ key: val('--id', '') || val('--key', '') });
      out(r);
      return r.ok ? 0 : (r.code || 4);
    }

    if (sub === 'ledger') {
      out(release.listLedger({ limit: Number(val('--limit', '20')) || 20 }));
      return 0;
    }

    if (sub === 'npm') {
      const nsub = args[2];
      if (nsub === 'workflow') {
        const r = await release.npmWorkflow({ configPath: val('--config', ''), write: has('--write') });
        out(r);
        return r.ok ? 0 : (r.code || 5);
      }
      if (nsub === 'dispatch') {
        const r = await release.npmDispatch({
          configPath: val('--config', ''),
          version: val('--version', ''),
          distTag: val('--dist-tag', ''),
          ref: val('--ref', ''),
          yes: has('--yes'),
          argv: process.argv.slice(2),
        });
        out(r);
        return r.ok ? 0 : (r.code || 5);
      }
      if (nsub === 'verify') {
        const r = await release.npmVerify({
          configPath: val('--config', ''),
          version: val('--version', ''),
          timeoutMs: Number(val('--timeout', '0')) * 1000 || undefined,
        });
        out(r);
        return r.ok ? 0 : (r.code || 5);
      }
      if (nsub === 'bootstrap') {
        const r = release.npmBootstrap({ configPath: val('--config', '') });
        console.log(r.text);
        return 0;
      }
      console.log('用法：release npm workflow [--write|--check] | dispatch --version X [--ref main] [--yes] | verify --version X | bootstrap');
      return 2;
    }

    if (sub === 'channels') {
      const csub = args[2];
      if (csub === 'discover') {
        const r = await release.channelsDiscover({ channel: val('--channel', 'feishu'), name: val('--name', '') });
        out(r);
        return r.ok ? 0 : (r.code || 5);
      }
      if (csub === 'test') {
        const r = await release.channelsTest({ channel: val('--channel', ''), chatId: val('--chat-id', ''), yes: has('--yes') });
        out(r);
        return r.ok ? 0 : (r.code || 5);
      }
      console.log('用法：release channels discover --feishu [--name X] | test --channel wecom|feishu [--yes]');
      return 2;
    }

    console.log('用法：release setup|login|plan|publish|status|ledger|npm ...|channels ...（详见 docs/release.md）');
    return 2;
  }

  if (cmd === 'vault-capture-text') {
    // 抓“标签 + 文本值”形式的密钥（百度/火山成功弹窗），直接写 vault
    const vendor = String(val('--vendor', 'baidu')).toLowerCase();
    const profile = String(val('--profile', 'muse-readonly-demo'));
    const akLabel = String(val('--ak-label', 'AccessKeyID'));
    const skLabel = String(val('--sk-label', 'AccessKeySecret'));
    const P = vendor.toUpperCase();
    const slug = profile.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    const r = await daemonPost('/capture-vault', {
      mode: 'text',
      fields: [{ name: 'ak', label: akLabel }, { name: 'sk', label: skLabel }],
      items: [
        { field: 'ak', name: `${P}_${slug}_AK`, env: `SRVPRICE_${P}_ACCESS_KEY` },
        { field: 'sk', name: `${P}_${slug}_SK`, env: `SRVPRICE_${P}_SECRET_KEY` }
      ],
      reason: 'srvprice client 按用户要求把厂商只读密钥存入 vault'
    }, 30000);
    out(r);
    return r.ok ? 0 : 6;
  }

  if (cmd === 'tabs') {
    const r = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port: cfg.defaultPort(), path: '/tabs', timeout: 8000 }, (res) => {
        let b = '';
        res.on('data', (d) => { b += d; });
        res.on('end', () => { try { resolve(JSON.parse(b)); } catch (_) { resolve({ ok: false, error: 'bad response' }); } });
      }).on('error', (e) => resolve({ ok: false, error: e.message }));
    });
    out(r);
    return r.ok ? 0 : 6;
  }

  if (cmd === 'use-tab') {
    const tabId = Number(val('--id', args[1]));
    if (!tabId) {
      console.log('用法：use-tab <tabId>（先 tabs 看列表）');
      return 2;
    }
    const r = await daemonPost('/use-tab', { tabId });
    out(r);
    return r.ok ? 0 : 6;
  }

  if (cmd === 'reload-ext') {
    const r = await daemonPost('/reload-extension', {});
    out(r);
    return r.ok ? 0 : 6;
  }

  // 把 env 里的 CSDN MCP token 下发给已配对的扩展（token 只从 env 取，不打印）
  if (cmd === 'csdn-config') {
    const token = process.env.CSDN_PUBLISH_MCP_TOKEN || '';
    if (!token) {
      out({ ok: false, error: '缺少 CSDN_PUBLISH_MCP_TOKEN（用 load-token / run-with-items 注入后运行）' });
      return 2;
    }
    const port = cfg.defaultPort();
    const mcpPort = Number(process.env.CSDN_PUBLISH_MCP_PORT || 3721);
    const payload = {
      token,
      serverUrl: 'ws://127.0.0.1:' + mcpPort,
      enabled: true
    };
    const r = await new Promise((resolve) => {
      const body = JSON.stringify(payload);
      const req = http.request({
        host: '127.0.0.1', port, path: '/csdn-config', method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-srvprice-token': cfg.readToken(),
          'content-length': Buffer.byteLength(body)
        },
        timeout: 20000
      }, (res) => {
        let d = '';
        res.on('data', (c) => { d += c; });
        res.on('end', () => {
          try { resolve(JSON.parse(d)); } catch (_) { resolve({ ok: false, error: 'bad json', raw: d.slice(0, 200) }); }
        });
      });
      req.on('error', (e) => resolve({ ok: false, error: e.message }));
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
      req.write(body); req.end();
    });
    out(r);
    return r.ok ? 0 : 6;
  }

  if (cmd === 'shot') {
    // 截当前厂商控制台标签页，保存 PNG 并返回路径
    const r = await daemonPost('/screenshot', {}, 30000);
    out(r);
    return r.ok ? 0 : 6;
  }

  if (cmd === 'gate') {
    // 页面内人工门：右下角弹卡片，CLI 阻塞等用户点「我完成了」
    const id = String(val('--id', 'gate-' + Date.now()));
    const title = String(val('--title', '需要人工操作'));
    const msgFlag = val('--message');
    const untilText = val('--until-text', '');
    const untilNotText = val('--until-not-text', '');
    const untilUrl = val('--until-url', '');
    const FLAGS = new Set(['--id', '--title', '--message', '--timeout',
      '--until-text', '--until-not-text', '--until-url']);
    const positional = [];
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (FLAGS.has(a)) { i++; continue; }
      if (a.startsWith('--')) continue;
      positional.push(a);
    }
    const message = String(msgFlag || positional.join(' '));
    const timeout = Number(val('--timeout', '900'));
    const r = await daemonExec({ step_id: 'gate', do: { action: 'prompt', id, title, message } });
    if (!r.ok) {
      out({ ok: false, error: r.error || 'prompt failed' });
      return 6;
    }
    console.log(`[gate] 已弹出人工门（${id}）：${message}`);
    console.log('[gate] 等你在页面右下角点「我完成了」…');
    const dismissGate = () => daemonExec({ step_id: 'gate-dismiss', do: { action: 'prompt', id, dismiss: true } }, 8000);
    const deadline = Date.now() + timeout * 1000;
    while (Date.now() < deadline) {
      await new Promise((r2) => setTimeout(r2, 1500));
      const s = await daemonExec({ step_id: 'ack', do: { action: 'ack_status', id } });
      if (s.ok && s.detail && s.detail.acked) {
        out({ ok: true, id, at: s.detail.at, via: 'button' });
        return 0;
      }
      // 条件满足也自动放行（比如登录后页面出现“用户列表”）；自动放行后把卡片收起
      if (untilText) {
        const t = await daemonExec({ step_id: 'until', do: { action: 'has_text', texts: [untilText] } });
        if (t.ok && t.detail && t.detail[untilText]) {
          await dismissGate();
          out({ ok: true, id, via: 'text', matched: untilText });
          return 0;
        }
      }
      if (untilNotText) {
        const t = await daemonExec({ step_id: 'until-not', do: { action: 'has_text', texts: [untilNotText] } });
        if (t.ok && t.detail && t.detail[untilNotText] === false) {
          await dismissGate();
          out({ ok: true, id, via: 'text-gone', matched: untilNotText });
          return 0;
        }
      }
      if (untilUrl) {
        const r2 = await daemonExec({ step_id: 'until-url', do: { action: 'report' } });
        const url = r2 && r2.detail && r2.detail.url;
        if (url && String(url).includes(untilUrl)) {
          await dismissGate();
          out({ ok: true, id, via: 'url', matched: untilUrl });
          return 0;
        }
      }
    }
    out({ ok: false, error: '等待超时', id });
    return 6;
  }

  if (cmd === 'probe') {
    // 页面探针：扩展用 scripting.executeScript 现取，不依赖 content script 版本/页面刷新
    const r = await daemonPost('/probe', {});
    out(r);
    return r.ok ? 0 : 6;
  }

  if (cmd === 'storage-state') {
    // 导出当前目标标签页的登录态（Playwright storage_state 形状），只落本地文件，不打印内容。
    // 用途：把用户本机已登录的 CSDN 会话导入 publisher（登录态不过对话）。
    const platform = String(val('--platform', 'csdn'));
    const domain = String(val('--domain', platform === 'csdn' ? 'csdn.net' : platform));
    const outFile = path.resolve(String(val('--out', path.join(cfg.appDir(), platform + '-storage-state.json'))));
    // 有些平台的登录 cookie 是 HttpOnly 且名字不通用（如博客园 ASP.NET Core cookie），
    // document.cookie 看不到，必须按名字 get。这里补已知的 HttpOnly 名字。
    const EXTRA_COOKIES = {
      cnblogs: ['.Cnblogs.AspNetCore.Cookies', '.AspNetCore.Cookies'],
      weibo: ['SUB', 'SUBP', 'SSOLoginState'],
      zhihu: ['z_c0'],
      weixin: ['slave_sid', 'bizuin', 'data_ticket']
    };
    const r = await daemonExec({
      step_id: 'storage-state',
      do: {
        action: 'storage_state',
        domain,
        url_contains: String(val('--url-contains', domain)),
        extra_names: EXTRA_COOKIES[platform] || undefined
      }
    }, 30000);
    if (!r || !r.ok || !r.detail) {
      out({ ok: false, error: (r && r.error) || 'storage_state failed' });
      return 6;
    }
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(r.detail), { mode: 0o600 });
    out({
      ok: true,
      file: outFile,
      cookies: (r.detail.cookies || []).length,
      cookie_names: (r.detail.cookies || []).map((c) => c.name).sort(),
      origins: (r.detail.origins || []).map((o) => o.origin),
      note: '文件含登录 Cookie（含 HttpOnly），只用于导入 publisher，别外传/别打印'
    });
    return 0;
  }

  if (cmd === 'cookies' && args[1] === 'account') {
    // 查看/设置默认 cookie 账号：支持 `cookies account <id>` 与 `cookies account set <id>`。
    const cookiestore = require('../lib/cookiestore');
    const isSet = args[2] === 'set';
    const id = String((isSet ? args[3] : args[2]) || val('--id') || '').trim();
    if (!id) {
      if (isSet) { out({ ok: false, error: '用法：cookies account set <平台主账号>' }); return 2; }
      out({ ok: true, account_id: cookiestore.getDefaultAccount(), resolved: cookiestore.resolveAccountId(), dir: cookiestore.accountsDir() });
      return 0;
    }
    const saved = cookiestore.setDefaultAccount(id);
    out({ ok: true, account_id: saved.account_id, note: '检测不到平台主账号时用它兜底；save 仍优先使用当前 cookie 里的真实平台账号' });
    return 0;
  }

  if (cmd === 'cookies' && args[1] === 'list') {
    // 列出本机按平台主账号分包的 cookie 包（只回元数据：包内平台账号身份/数量，不回 cookie 值）。
    const cookiestore = require('../lib/cookiestore');
    const accounts = cookiestore.listAccounts();
    out({ ok: true, dir: cookiestore.accountsDir(), account_count: accounts.length, accounts });
    return 0;
  }

  if (cmd === 'cookies' && args[1] === 'report') {
    // 把本机 cookie 包元数据上报给 srvprice console（无 cookie 值）。
    const cookiestore = require('../lib/cookiestore');
    const cr = require('../lib/cookiereport');
    const mi = require('../lib/machineinfo');
    let accountId = cookiestore.resolveAccountId(val('--account'));
    let rd = accountId ? cookiestore.readState(accountId) : { state: null };
    if (!rd.state) {
      // 未设置账号时，若本机只有一个账号包，就用它。
      const list = cookiestore.listAccounts().filter((a) => !a.legacy);
      if (list.length === 1) { accountId = list[0].account_id; rd = cookiestore.readState(accountId); }
    }
    if (!accountId || !rd.state) {
      out({ ok: false, error: '找不到 cookie 包：先 cookies save（或 cookies account set <平台主账号>）' });
      return 2;
    }
    const state = rd.state;
    let rows = [], machine = null, report = null;
    try {
      rows = cr.buildRows({ cookies: state.cookies || [], platforms: state.platforms || {} });
      if (!has('--no-machine-info')) {
        machine = mi.collect();
        if (!has('--no-ip')) machine.public_ip = await mi.publicIp();
      }
      const payload = cr.buildPayload({
        accountId, nodeId: state.node_id || cookiestore.resolveNodeId(),
        machine, rows, savedAt: new Date().toISOString()
      });
      report = await cr.sendReport(payload);
    } catch (e) {
      report = { ok: false, error: String(e.message || e).slice(0, 200) };
    }
    out({
      ok: !!report.ok, account_id: accountId, rows: rows.length, platforms: rows.length,
      machine: machine ? { hostname: machine.hostname, machine_hash: machine.machine_hash, public_ip: machine.public_ip } : null,
      report
    });
    if (report.ok) return 0;
    return (report.skipped && /session/.test(String(report.reason))) ? 7 : 6;
  }

  if (cmd === 'cookies' && ['export', 'import', 'save', 'restore'].includes(args[1])) {
    // Cookie 搬家：在「已登录的浏览器」export/save，在「目标浏览器」import/restore。
    // save/restore 按客户端账号分包：cookies/accounts/<accountId>/state.json（含平台账号身份）。
    // 文件含登录凭据：不打印值，只报数量/域名；文件权限 0600。
    const userconfig = require('../lib/userconfig');
    const formats = require('../lib/formats');
    const cookiestore = require('../lib/cookiestore');
    const rt = userconfig.runtime();
    const port = rt.bridge_port || cfg.defaultPort();
    const execOnBridge = (step, timeoutMs) => bc.execStep(step, timeoutMs || 60000, { port });
    const matrix = formats.matrix().platforms || {};
    let accountId = cookiestore.resolveAccountId(val('--account'));
    const plats = vals('--platforms').flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
    const urls = vals('--urls').flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
    const domains = vals('--domains').flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
    for (const p of plats) {
      const lu = (matrix[p] || {}).login_url;
      if (lu) urls.push(lu);
      for (const d of ((matrix[p] || {}).domains || [])) domains.push(d);
    }
    if (args[1] === 'save' || args[1] === 'restore') {
      if (!plats.length && !urls.length && !domains.length) {
        for (const [, v] of Object.entries(matrix)) {
          if (!v.login_url) continue;
          urls.push(v.login_url);
          for (const d of (v.domains || [])) domains.push(d);
        }
      }
      if (args[1] === 'save') {
        if (!urls.length && !domains.length) { out({ ok: false, error: '没有可导出的平台' }); return 2; }
        const r = await execOnBridge({ step_id: 'cookies-save', do: { action: 'cookies_export', urls, domains } }, 180000);
        if (!r || !r.ok || !r.detail) { out({ ok: false, error: (r && r.error) || 'cookies_export failed' }); return 6; }
        const cookies = r.detail.cookies || [];
        // 包主键 = 平台主账号（从刚抓到的 cookies 派生）；首次自动记住，避免下次换名。
        const detected = cookiestore.detectPlatforms(cookies);
        const derivedId = cookiestore.resolveAccountId(val('--account'), detected);
        if (!derivedId) {
          out({
            ok: false,
            error: '无法从当前 cookie 推断平台主账号：先 cookies account set <平台主账号>（如 aliyun_1192039159078549）',
            detected: cookiestore.summarizePlatforms(detected)
          });
          return 2;
        }
        const configured = cookiestore.getDefaultAccount();
        const explicitAccount = val('--account') || process.env.SRVPRICE_COOKIE_ACCOUNT;
        const derived = !configured && !explicitAccount;
        accountId = derivedId;
        if (derived) {
          try { cookiestore.setDefaultAccount(accountId); } catch (_) {}
        }
        // 配置里的默认账号与当前真实登录账号不一致：以检测到的为准，并提示（不静默串包）。
        const accountConfigMismatch = (configured && configured !== derivedId && !explicitAccount)
          ? { configured: configured, detected: derivedId } : null;
        const prev = cookiestore.readState(accountId);
        const prevCount = prev.state ? (prev.state.cookie_count || (prev.state.cookies || []).length) : 0;
        const state = cookiestore.buildState({
          accountId, nodeId: cookiestore.resolveNodeId(), cookies,
          previous: prev.state
        });
        const explicitFile = val('--file');
        const wrote = cookiestore.writeState(accountId, state, explicitFile ? { file: path.resolve(String(explicitFile)) } : {});
        // 上报元数据（不含 cookie 值）；失败只提示，不影响保存结果与退出码。
        let report = null;
        if (!has('--no-report') && process.env.SRVPRICE_NO_REPORT !== '1') {
          try {
            const cr = require('../lib/cookiereport');
            const mi = require('../lib/machineinfo');
            const rows = cr.buildRows({ cookies, platforms: state.platforms || {} });
            const machine = mi.collect();
            if (process.env.SRVPRICE_NO_IP !== '1') machine.public_ip = await mi.publicIp();
            const payload = cr.buildPayload({ accountId, nodeId: state.node_id, machine, rows, savedAt: state.saved_at });
            report = await cr.sendReport(payload);
          } catch (e) {
            report = { ok: false, error: String(e.message || e).slice(0, 160) };
          }
          if (report && report.skipped) console.error('cookie 元数据未上报：' + (report.hint || report.reason));
        }
        try {
          platformstate.recordCookieSave({ account: accountId, platforms: Object.keys(state.platforms || {}), file: wrote.file || '' });
        } catch (_) {}
        out({
          ok: true, account_id: accountId, account_auto_set: derived, account_config_mismatch: accountConfigMismatch,
          node_id: state.node_id, file: wrote.file, backup: wrote.backup,
          primary_account: state.primary_account,
          cookies: cookies.length, previous_cookies: prevCount,
          shrink: prevCount > cookies.length ? { from: prevCount, to: cookies.length } : null,
          domains: [...new Set(cookies.map((c) => c.domain))].sort().slice(0, 40),
          platforms: cookiestore.summarizePlatforms(state.platforms),
          changed_platform_accounts: state.changed_platform_accounts,
          report,
          note: '已按平台主账号保存；包内记录各域名平台账号身份；Chrome 重启后可用 cookies restore --account ' + accountId + ' 回填'
        });
        return 0;
      }
      // restore：--file > 账号包 > 旧版扁平包（legacy）；显式文件缺失必须报错，不能回退成别的包。
      const explicitFile = val('--file');
      let stateFile = null;
      let payload = null;
      let legacy = false;
      if (explicitFile) {
        stateFile = path.resolve(String(explicitFile));
        if (!fs.existsSync(stateFile)) { out({ ok: false, error: '找不到 --file：' + stateFile }); return 2; }
        try { payload = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
        catch (e) { out({ ok: false, error: 'JSON 解析失败：' + e.message }); return 2; }
        if (payload && !Array.isArray(payload) && payload.account_id && accountId
            && String(payload.account_id) !== String(accountId) && !has('--force')) {
          out({ ok: false, error: 'cookie 包属于账号 ' + payload.account_id + '，与请求的 ' + accountId + ' 不一致；确认要导入请加 --force' });
          return 2;
        }
      } else if (accountId) {
        stateFile = cookiestore.accountStateFile(accountId);
        if (fs.existsSync(stateFile)) {
          try { payload = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
          catch (e) { out({ ok: false, error: 'JSON 解析失败：' + e.message }); return 2; }
        } else {
          const rd = cookiestore.readState(accountId);
          if (!rd.state) { out({ ok: false, error: '没有该账号的 cookie 包：先 cookies save --account ' + accountId }); return 2; }
          payload = rd.state; stateFile = rd.file; legacy = rd.legacy;
        }
      } else {
        // 没有配置账号时仍允许恢复旧版扁平包（升级用户）
        stateFile = cookiestore.stateFile();
        if (!fs.existsSync(stateFile)) { out({ ok: false, error: '没有 cookie 包：先 cookies save（或 cookies account <平台主账号>）' }); return 2; }
        try { payload = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
        catch (e) { out({ ok: false, error: 'JSON 解析失败：' + e.message }); return 2; }
        legacy = true;
      }
      const list = Array.isArray(payload) ? payload : (payload.cookies || []);
      const r = await execOnBridge({ step_id: 'cookies-restore', do: { action: 'cookies_import', cookies: list } }, 300000);
      const detail = (r && r.detail) || {};
      const restoreAccount = accountId || (payload && !Array.isArray(payload) && payload.account_id) || (legacy ? 'legacy' : null);
      out({ ok: !!(r && r.ok), account_id: restoreAccount, legacy, target: 'bridge:' + port, file: stateFile, imported: detail.imported, failed: detail.failed, total: detail.total, error: (r && r.error) || null });
      return r && r.ok ? 0 : 6;
    }

    if (args[1] === 'export') {
      if (!urls.length && !domains.length) {
        out({ ok: false, error: '缺 --platforms / --urls / --domains' });
        return 2;
      }
      const r = await execOnBridge({ step_id: 'cookies-export', do: { action: 'cookies_export', urls, domains } }, 180000);
      if (!r || !r.ok || !r.detail) {
        out({ ok: false, error: (r && r.error) || 'cookies_export failed' });
        return 6;
      }
      const cookies = r.detail.cookies || [];
      const outFile = path.resolve(String(val('--out', cookiestore.exportFile('export.json'))));
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      const platforms = cookiestore.detectPlatforms(cookies);
      const primary = cookiestore.primaryPlatformAccount(platforms);
      const exportAccountId = accountId || (primary && primary.key) || null;
      fs.writeFileSync(outFile, JSON.stringify({
        version: 2,
        account_id: exportAccountId,
        primary_account: primary,
        node_id: cookiestore.resolveNodeId(),
        exported_at: new Date().toISOString(),
        urls, domains, platforms, cookies
      }, null, 2) + '\n', { mode: 0o600 });
      out({
        ok: true, account_id: exportAccountId, file: outFile, cookies: cookies.length,
        domains: [...new Set(cookies.map((c) => c.domain))].sort().slice(0, 40),
        platforms: cookiestore.summarizePlatforms(platforms),
        note: '文件含登录 Cookie，只用于导入另一个 Chrome；按客户端账号归属，别外传/别打印'
      });
      return 0;
    }
    const file = path.resolve(String(val('--file', '')));
    if (!file || !fs.existsSync(file)) {
      out({ ok: false, error: '缺 --file（cookies export 导出的 JSON）' });
      return 2;
    }
    let payload;
    try { payload = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { out({ ok: false, error: 'JSON 解析失败：' + e.message }); return 2; }
    let list = Array.isArray(payload) ? payload : (payload.cookies || []);
    if (plats.length) {
      const wanted = plats.map((p) => { try { return new URL((matrix[p] || {}).login_url).hostname.replace(/^www\./, ''); } catch (_) { return ''; } }).filter(Boolean);
      list = list.filter((c) => {
        const d = String(c.domain || '').replace(/^\./, '');
        return wanted.some((w) => d === w || d.endsWith('.' + w) || w.endsWith('.' + d));
      });
    }
    const r = await execOnBridge({ step_id: 'cookies-import', do: { action: 'cookies_import', cookies: list } }, 300000);
    const detail = (r && r.detail) || {};
    out({ ok: !!(r && r.ok), target: 'bridge:' + port, imported: detail.imported, failed: detail.failed, total: detail.total, error: (r && r.error) || null });
    return r && r.ok ? 0 : 6;
  }

  if (cmd === 'cookie' && args[1] === 'keepalive') {
    // 平台登录 cookie 保活：会话有 TTL（如某些平台 ~7 天），到期前用专用 Chrome 带着有效 cookie
    //   重访该平台的「登录态页面」(editor/draft/home)，让平台重发/滑动续期 cookie。需先 `up`（桥在跑）。
    //   用法：cookie keepalive [--platforms a,b] [--days N] [--all] [--dry-run] [--wait ms]
    const userconfig = require('../lib/userconfig');
    const formats = require('../lib/formats');
    const rt = userconfig.runtime();
    const port = rt.bridge_port || cfg.defaultPort();
    const execOnBridge = (step, timeoutMs) => bc.execStep(step, timeoutMs || 60000, { port });
    const matrix = formats.matrix().platforms || {};
    const plats = vals('--platforms').flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
    const days = Number(val('--days', '4'));
    const threshold = Number.isFinite(days) && days >= 0 ? days : 4;
    const refreshAll = has('--all');
    const dry = has('--dry-run');
    const waitMs = Number(val('--wait', '8000')) || 8000;
    const names = plats.length ? plats : Object.keys(matrix).filter((p) => matrix[p] && (matrix[p].editor_url || matrix[p].login_url));
    if (!names.length) { out({ ok: false, error: '没有可选平台' }); return 2; }
    const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (_) { return ''; } };
    const urls = [];
    for (const p of names) {
      const v = matrix[p] || {};
      const u = v.editor_url || v.draft_url || v.login_url;
      if (u) urls.push(u);
      for (const d of (v.domains || [])) urls.push('https://' + String(d).replace(/^\./, '') + '/');
    }
    const ex = await execOnBridge({ step_id: 'cookie-keepalive-read', do: { action: 'cookies_export', urls } }, 180000).catch((e) => ({ ok: false, error: String(e.message || e) }));
    if (!ex || !ex.ok || !ex.detail) { out({ ok: false, error: (ex && ex.error) || '读取 cookie 失败：先运行 srvprice-client up' }); return 6; }
    const allCookies = ex.detail.cookies || [];
    const nowSec = Date.now() / 1000;
    const results = [];
    for (const p of names) {
      const v = matrix[p] || {};
      const home = v.editor_url || v.draft_url || v.login_url || ('https://' + ((v.domains || [''])[0] || ''));
      const host = hostOf(home);
      const mine = allCookies.filter((c) => {
        const d = String(c.domain || '').replace(/^\./, '');
        return host && (d === host || host.endsWith('.' + d) || d.endsWith('.' + host));
      });
      let maxExp = 0;
      for (const c of mine) { const e = Number(c.expires); if (Number.isFinite(e) && e > nowSec && e > maxExp) maxExp = e; }
      const daysLeft = maxExp > 0 ? Math.round(((maxExp - nowSec) / 86400) * 10) / 10 : null;
      const entry = { platform: p, cookies: mine.length, days_left: daysLeft };
      if (!mine.length) { entry.action = 'no_cookies'; results.push(entry); continue; }
      const need = refreshAll || (daysLeft != null && daysLeft <= threshold);
      if (!need) { entry.action = 'ok'; results.push(entry); continue; }
      if (dry) { entry.action = 'would_refresh'; results.push(entry); continue; }
      try {
        const op = await execOnBridge({ step_id: 'cookie-keepalive-open', do: { action: 'open', url: home, new_tab: true } }, 30000);
        if (!op || op.ok === false) { entry.action = 'open_failed'; entry.error = (op && op.error) || 'open failed'; results.push(entry); continue; }
        await new Promise((r) => setTimeout(r, waitMs));
        await execOnBridge({ step_id: 'cookie-keepalive-close', do: { action: 'close', match: host } }, 20000).catch(() => null);
        entry.action = 'refreshed';
      } catch (e) { entry.action = 'error'; entry.error = String(e.message || e).slice(0, 200); }
      results.push(entry);
    }
    out({ ok: true, port, threshold_days: threshold, dry_run: dry, results });
    return 0;
  }

  if (cmd === 'free' && args[1] === 'inventory') {
    // 最小资源目录（data/free-resources.json）：按 report(3) §六 顺序录入的免费平台清单。
    const fr = require('../lib/free_resources');
    let doc;
    try { doc = fr.load(); }
    catch (e) { out({ ok: false, error: '无法读取 free-resources.json：' + e.message }); return 2; }
    const errs = fr.validate(doc);
    if (errs.length) { out({ ok: false, error: errs.join('; '), errors: errs }); return 2; }
    const all = doc.items || [];
    const noVal = (flag) => {
      const raw = val(flag);
      return raw === undefined || String(raw).startsWith('--');
    };
    let category;
    if (args.includes('--category')) {
      if (noVal('--category')) { out({ ok: false, error: '--category 需要取值，如 --category 1,2,3' }); return 2; }
      category = String(val('--category')).split(',').map((s) => s.trim()).filter(Boolean).map(Number);
      if (!category.length || category.some((n) => !fr.CATEGORIES.includes(n))) {
        out({ ok: false, error: '--category 只支持 ' + fr.CATEGORIES.join(',') + '（可逗号分隔）' }); return 2;
      }
    }
    let channel;
    if (args.includes('--channel')) {
      if (noVal('--channel')) { out({ ok: false, error: '--channel 需要取值（' + fr.CHANNELS.join('|') + '）' }); return 2; }
      channel = String(val('--channel'));
      if (!fr.CHANNELS.includes(channel)) { out({ ok: false, error: '--channel 只支持：' + fr.CHANNELS.join('|') }); return 2; }
    }
    let onboarding;
    if (args.includes('--onboarding')) {
      if (noVal('--onboarding')) { out({ ok: false, error: '--onboarding 需要取值（' + fr.ONBOARD_MODES.join('|') + '）' }); return 2; }
      onboarding = String(val('--onboarding'));
      if (!fr.ONBOARD_MODES.includes(onboarding)) { out({ ok: false, error: '--onboarding 只支持：' + fr.ONBOARD_MODES.join('|') }); return 2; }
    }
    const list = fr.query({ fuelOnly: has('--fuel-only'), category, channel, onboarding }, all);
    const withStale = list.map((it) => Object.assign({}, it, { stale: fr.isStale(it) }));
    if (has('--json')) { out({ ok: true, count: withStale.length, items: withStale, summary: fr.summary(all) }); return 0; }
    for (const it of withStale) console.log(fr.line(it) + (it.stale ? '  [STALE: 需复核]' : ''));
    const s = fr.summary(all);
    console.log(`合计 ${s.total} 条（可计入粮仓 ${s.fuel}，待复核 ${s.stale}）｜ auto ${s.byOnboard.auto} / extension ${s.byOnboard.extension} / none ${s.byOnboard.none}`);
    return 0;
  }

  if (cmd === 'web' && args[1] === 'setup') {
    const ws = require('../lib/websearch');
    const key = await askPassword('Tavily API key（tvly-…，不回显）: ');
    if (!key) { out({ ok: false, error: '未输入 key' }); return 2; }
    try { ws.setKey(key); } catch (e) { out({ ok: false, error: e.message }); return 2; }
    out(ws.status());
    return 0;
  }

  if (cmd === 'web' && args[1] === 'status') {
    out(require('../lib/websearch').status());
    return 0;
  }

  if (cmd === 'web' && args[1] === 'search') {
    const ws = require('../lib/websearch');
    const q = args[2];
    if (!q || String(q).startsWith('--')) {
      out({ ok: false, error: '用法：srvprice-client web search "<query>" [--max-results N] [--depth basic|advanced] [--topic news] [--days N] [--domains a,b]' });
      return 2;
    }
    const csv = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
    const r = await ws.search({
      query: q,
      max_results: val('--max-results', 5),
      search_depth: val('--depth', 'basic'),
      topic: val('--topic', 'general'),
      days: val('--days', undefined),
      include_domains: csv(val('--domains', '')),
      exclude_domains: csv(val('--exclude-domains', '')),
    });
    out(r);
    return r.ok ? 0 : 2;
  }

  if (cmd === 'web' && args[1] === 'read') {
    const ws = require('../lib/websearch');
    const urls = args.slice(2).filter((a) => /^https?:\/\//i.test(a));
    if (!urls.length) { out({ ok: false, error: '用法：srvprice-client web read <url> [<url>...] [--depth basic|advanced] [--max-chars N]' }); return 2; }
    const r = await ws.read({ urls, extract_depth: val('--depth', 'basic'), max_chars: val('--max-chars', undefined) });
    out(r);
    return r.ok ? 0 : 2;
  }

  if (cmd === 'web' && args[1] === 'research') {
    const ws = require('../lib/websearch');
    const input = args[2] && !String(args[2]).startsWith('--') ? args[2] : '';
    const r = await ws.research({ input, confirm: has('--confirm'), model: val('--model', 'mini'), request_id: val('--request-id', undefined) });
    out(r);
    return r.ok ? 0 : 2;
  }

  if (cmd === 'free' && args[1] === 'connect') {
    // 领取后把已到手的免费 key 自动双写：① 本地 srv-vault ② tokenexchage(user_keys) → 上架（可自用/可买卖）。
    //   --dry-run 只读 canonical 打印将抓取的 vendor/key页/将上架参数（离线可跑，不碰浏览器）。
    const fc = require('../lib/freeconnect');
    const vendorArg = String(val('--vendor', ''));
    const modelOverride = String(val('--model', '') || '').trim();
    const dry = has('--dry-run');
    const names = (vendorArg && !has('--all')) ? vendorArg.split(',').map((s) => s.trim()).filter(Boolean) : fc.allVendors();
    const offeringForVendor = (canon, v) => {
      const base = fc.offeringFor(canon, v);
      if (!modelOverride) return base;
      // 一把 key 只能挂一条 listing：用 --model 指定该平台上架的免费模型。
      return Object.assign({ has_quota: false }, base || {}, { model: modelOverride });
    };
    if (dry) {
      const canon = await fc.fetchCanonical();
      const plans = names.map((v) => {
        const page = fc.pageFor(v);
        const off = offeringForVendor(canon, v);
        return { vendor: v, platform: page ? page.platform : null, key_url: page ? page.key_url : null, vault: page ? page.vault_name : null, list_as: off ? (off.has_quota ? 'free' : 'paid') : null, offering: off };
      });
      out({ ok: true, dry_run: true, canonical: fc.CANONICAL_URL, canonical_ok: !!canon, plans });
      return 0;
    }
    const canon = await fc.fetchCanonical();
    if (!canon) { out({ ok: false, error: 'canonical (165 /api/free-quotas) 不可达，已中止：避免把免费额度当付费上架' }); return 6; }
    const fromVault = has('--from-vault');
    const results = [];
    for (const v of names) {
      const page = fc.pageFor(v);
      if (!page) { results.push({ vendor: v, ok: false, error: '无 key 页映射（data/free-key-pages.json）' }); continue; }
      const off = offeringForVendor(canon, v);
      if (fromVault) { results.push(await fc.connectFromVault(v, off)); continue; }
      results.push(await fc.connectOne(page, off, { captureOnly: has('--capture-only') }));
    }
    out({ ok: results.every((r) => r.ok), results });
    return results.every((r) => r.ok) ? 0 : 6;
  }

  if (cmd === 'article' && args[1] === 'push') {
    // 直接用用户自己的浏览器把一篇 Markdown 推到平台（第一版：CSDN）。
    //   用法：article push csdn --file <md> [--title T] [--publish] [--keep-tabs]
    // 默认只保存草稿；--publish 才会点「发布文章」（走两段弹窗）。
    const platform = String(args[2] || '');
    if (platform !== 'csdn') {
      console.log('目前只支持 csdn');
      return 2;
    }
    const file = val('--file');
    if (!file) {
      console.log('用法：article push csdn --file <md> [--title T] [--publish] [--keep-tabs]');
      return 2;
    }
    const mdPath = path.resolve(String(file));
    if (!fs.existsSync(mdPath)) { console.log('找不到文件：' + mdPath); return 4; }
    const lines = fs.readFileSync(mdPath, 'utf8').split(/\r?\n/);
    let title = String(val('--title', ''));
    let start = 0;
    if (!title) {
      const i = lines.findIndex((l) => /^#\s+/.test(l));
      if (i >= 0) { title = lines[i].replace(/^#\s+/, '').trim(); start = i + 1; }
    }
    if (!title) { console.log('缺标题：文件首行写「# 标题」或用 --title'); return 2; }
    const body = lines.slice(start).join('\n').trim();
    if (!body) { console.log('正文为空：标题下面要有内容'); return 2; }

    const opened = [];
    const exec = async (step, timeoutMs) => {
      const r = await daemonExec(step, timeoutMs || 60000);
      const m = /(?:new_tab|tab):(\d+)/.exec(String((r && r.detail) || ''));
      if (m) opened.push(Number(m[1]));
      return r;
    };
    const probeText = async () => {
      const p = await daemonPost('/probe', {}, 15000);
      const frames = (p && p.detail && p.detail.frames) || [];
      return frames.map((f) => String(f.text_sample || '')).join(' ');
    };
    const openStep = {
      step_id: 'open_editor',
      do: { action: 'open', url: 'https://editor.csdn.net/md/', new_tab: true },
      verify: { text: '发布文章|保存|标题|Markdown', timeout_ms: 20000 },
      fail_when: { text: '登录' },
      login_wall: {
        message: '请先登录 CSDN；登录后自动继续，检测不到时点「我已完成」',
        timeout_ms: 300000,
        auto: { text: '发布文章|Markdown|保存草稿', timeout_ms: 300000 }
      }
    };
    let r = await exec(openStep);
    if (!r.ok && /登录|登入|login|sign\s*in/i.test(String(r.error || ''))) {
      const w = await waitHumanGate('CSDN 分发', openStep, { reason: 'login_wall', error: r.error });
      if (w.ok) {
        r = await exec(Object.assign({}, openStep, {
          do: Object.assign({}, openStep.do, { new_tab: false })
        }));
      }
    }
    if (!r.ok) { out({ ok: false, step: 'open_editor', error: r.error }); return 6; }

    const t = await exec({ step_id: 'fill_title', do: { action: 'fill_title', value: title },
      verify: { text: '' }, fail_when: {} });
    if (!t.ok) { out({ ok: false, step: 'fill_title', error: t.error }); return 6; }

    const hint = body.replace(/^[#>*\-\s`]+/gm, ' ').replace(/\s+/g, ' ').trim().slice(0, 10);
    const b = await exec({ step_id: 'fill_body', do: { action: 'fill_body', value: body },
      verify: { text: hint, timeout_ms: 15000 }, fail_when: {} });
    if (!b.ok) { out({ ok: false, step: 'fill_body', error: b.error, hint }); return 6; }

    // 保存草稿：先点按钮，找不到按钮就看自动保存状态
    let saved = await exec({ step_id: 'save_draft', do: { action: 'dom_click', text: '保存草稿' },
      verify: { text: '文章已保存|保存成功|草稿已保存', timeout_ms: 8000 }, fail_when: {} });
    if (!saved.ok) {
      saved = await exec({ step_id: 'save_draft2', do: { action: 'dom_click', text: '保存' },
        verify: { text: '文章已保存|保存成功|草稿已保存', timeout_ms: 8000 }, fail_when: {} });
    }
    if (!saved.ok) {
      // CSDN 标题+正文填好后会自动保存，URL 里会出现 articleId —— 这算保存成功
      const txt = await probeText();
      const rep = await daemonExec({ step_id: 'report', do: { action: 'report' } }, 10000);
      const u = (rep && rep.detail && rep.detail.url) || '';
      saved = {
        ok: /articleId=\d+/.test(u) || /文章已保存|保存成功|草稿已保存/.test(txt),
        detail: u.includes('articleId=') ? 'autosave:url' : (txt ? 'autosave:probe' : 'unsaved')
      };
    }

    let url = '';
    if (has('--publish')) {
      const pub = await exec({ step_id: 'publish', do: { action: 'publish_modal' },
        verify: { text: '' }, fail_when: {} }, 90000);
      const deadline = Date.now() + 90000;
      while (Date.now() < deadline) {
        await new Promise((r2) => setTimeout(r2, 2000));
        const rep = await daemonExec({ step_id: 'report', do: { action: 'report' } }, 10000);
        const u = (rep && rep.detail && rep.detail.url) || '';
        if (/blog\.csdn\.net\/[^/]+\/article\/details\/\d+/.test(u)) { url = u.split('?')[0]; break; }
      }
      if (!url) {
        out({ ok: false, step: 'publish', error: (pub && pub.error) || '未抓到文章 URL', saved: saved.ok });
        return 6;
      }
    }

    const keep = has('--keep-tabs');
    if (!keep && opened.length) await daemonCloseTabs(opened);
    out({ ok: true, platform, title, body_chars: body.length, saved: saved.ok,
      detail: saved.detail || null, url, tabs_closed: !keep });
    return 0;
  }

  if (cmd === 'article' && args[1] === 'publish') {
    // 发布腿：在用户浏览器里打开草稿编辑页，agent 点发布（两段式），再核验公网 URL。
    //   用法：article publish csdn|zhihu --article <draftId> [--keep-tabs] [--no-verify]
    const platform = String(args[2] || '');
    const aid = String(val('--article', ''));
    if ((platform !== 'csdn' && platform !== 'zhihu') || !aid) {
      console.log('用法：article publish csdn|zhihu --article <draftId> [--keep-tabs] [--no-verify]');
      return 2;
    }
    const opened = [];
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const exec = async (step, timeoutMs) => {
      const r = await daemonExec(step, timeoutMs || 60000);
      const m = /(?:new_tab|tab):(\d+)/.exec(String((r && r.detail) || ''));
      if (m) opened.push(Number(m[1]));
      return r;
    };
    const reportUrl = async () => {
      const rep = await daemonExec({ step_id: 'report', do: { action: 'report' } }, 10000);
      return (rep && rep.detail && rep.detail.url) || '';
    };
    const waitUrl = async (re, ms) => {
      const dl = Date.now() + ms;
      while (Date.now() < dl) {
        const u = await reportUrl();
        if (re.test(u)) return u;
        await sleep(2000);
      }
      return '';
    };
    const draftUrl = platform === 'csdn'
      ? 'https://editor.csdn.net/md?articleId=' + aid
      : 'https://zhuanlan.zhihu.com/p/' + aid + '/edit';
    const open = await exec({
      step_id: 'open_draft',
      do: { action: 'open', url: draftUrl, new_tab: true },
      verify: {
        text: platform === 'csdn' ? '发布|Markdown|编辑' : '发布|编辑|正文',
        timeout_ms: 30000
      },
      fail_when: {}
    });
    if (!open.ok) { out({ ok: false, step: 'open_draft', error: open.error }); return 6; }
    // 扩展热载会清掉 targetTabId：显式把目标切回刚打开的这个草稿页
    if (opened.length) await daemonPost('/use-tab', { tabId: opened[opened.length - 1] });
    let url = '';
    if (platform === 'csdn') {
      const pub = await exec({
        step_id: 'publish',
        do: { action: 'publish_modal' },
        verify: { text: '' },
        fail_when: {}
      }, 90000);
      url = await waitUrl(
        /blog\.csdn\.net\/[^/]+\/article\/details\/\d+|mp\.csdn\.net\/mp_blog\/creation\/success\/\d+/,
        90000);
      if (!url) {
        out({ ok: false, step: 'publish', error: (pub && pub.error) || '未抓到文章 URL',
          current: await reportUrl() });
        return 6;
      }
      // 成功页（正在审核）不会自动跳文章页：点「查看文章」，同页或新标签都接受
      if (/creation\/success/.test(url)) {
        await exec({ step_id: 'open_article', do: { action: 'click', match: { text: '查看文章' } },
          verify: { text: '' }, fail_when: {} });
        const direct = await waitUrl(/blog\.csdn\.net\/[^/]+\/article\/details\/\d+/, 20000);
        if (direct) {
          url = direct;
        } else {
          const tabs = await daemonGet('/tabs');
          const hit = ((tabs && tabs.tabs) || [])
            .find((t) => /blog\.csdn\.net\/[^/]+\/article\/details\/\d+/.test(String(t.url || '')));
          if (hit) {
            await daemonPost('/use-tab', { tabId: hit.id });
            opened.push(Number(hit.id));
            url = String(hit.url);
          }
        }
      }
      url = url.split('?')[0];
    } else {
      const p1 = await exec({
        step_id: 'publish_1',
        do: { action: 'click', match: { text: '发布', last: true } },
        verify: { text: '' }, fail_when: {}
      });
      await sleep(2500);
      const p2 = await exec({
        step_id: 'publish_2',
        do: { action: 'click', match: { text: '发布', last: true } },
        verify: { text: '' }, fail_when: {}
      });
      // 公开页是 /p/<id> 或 /p/<id>/；/p/<id>/edit 是编辑器，不能算发布成功。
      url = await waitUrl(new RegExp('zhuanlan\\.zhihu\\.com/p/' + aid + '(?:\\?|#|\\/?$)'), 90000);
      if (!url) {
        out({ ok: false, step: 'publish', error: (p2 && p2.error) || '未跳到公开页',
          first: (p1 && p1.error) || null, current: await reportUrl() });
        return 6;
      }
      url = url.split('?')[0];
    }
    // 公网核验：先直连；被反爬（403/空标题）时用用户浏览器打开一次，读页面标题
    let verify = null;
    if (!has('--no-verify')) {
      const direct = await verifyPublic(url);
      if (direct && !direct.error && direct.status < 400 && direct.title) {
        verify = direct;
      } else {
        const o = await exec({
          step_id: 'verify_open',
          do: { action: 'open', url, new_tab: true },
          verify: { text: '' }, fail_when: {}
        });
        await sleep(3000);
        const rep = await daemonExec({ step_id: 'report', do: { action: 'report' } }, 10000);
        verify = {
          http: direct,
          browser: o.ok ? {
            url: (rep && rep.detail && rep.detail.url) || url,
            title: (rep && rep.detail && rep.detail.title) || ''
          } : { error: o.error || 'open failed' }
        };
      }
    }
    const keep = has('--keep-tabs');
    if (!keep && opened.length) await daemonCloseTabs(opened);
    out({ ok: true, platform, article: aid, url, verify, tabs_closed: !keep });
    return 0;
  }

  if (cmd === 'article' && args[1] === 'mark-published') {
    const jid = String(val('--id', args[2]) || '');
    const url = String(val('--url', '') || '');
    const token = process.env.PUBLISHER_TOKEN || '';
    if (!jid || !url || !token) {
      out({ ok: false, error: '用法：article mark-published <jobId> --url <http(s) URL>（token 用 vault 注入 PUBLISHER_TOKEN）' });
      return 2;
    }
    const pub = createPublisherClient({
      baseUrl: String(val('--base', process.env.PUBLISHER_BASE || 'https://pub.xgeo.asia')),
      token,
    });
    try {
      const r = await pub.markPublished(jid, { url, note: String(val('--note', '') || '') });
      out(r);
      return 0;
    } catch (e) {
      out({ ok: false, error: e.message, status: e.status || 0 });
      return e.status === 404 ? 4 : 6;
    }
  }

  if (cmd === 'article' && args[1] === 'platforms') {
    // 列出 MCP 支持的平台与当前浏览器登录态（账号名）
    const mcpToken = process.env.CSDN_PUBLISH_MCP_TOKEN || '';
    if (!mcpToken) {
      out({ ok: false, error: '缺少 CSDN_PUBLISH_MCP_TOKEN' });
      return 2;
    }
    const mcpUrl = String(process.env.CSDN_PUBLISH_MCP_URL || 'http://127.0.0.1:3721');
    const mcp = createMcpBridge({ baseUrl: mcpUrl, token: mcpToken });
    try {
      const lp = await mcp.listPlatforms(has('--refresh'));
      const arr = Array.isArray(lp) ? lp : (lp.platforms || []);
      const rows = arr.map((p) => ({
        platform: p.id, name: p.name,
        authenticated: !!p.authenticated, account: p.username || '',
        formats: (p.supportsFormat || []).join('|'),
        error: p.error || '',
      }));
      out({ ok: true, count: rows.length,
            authenticated: rows.filter((r) => r.authenticated).length, platforms: rows });
      return 0;
    } catch (e) {
      out({ ok: false, error: 'MCP 桥不可达：' + e.message });
      return 5;
    }
  }

  if (cmd === 'article' && args[1] === 'login-all') {
    // 每个平台开一个登录/创作者页面（新标签），人工登录用；不关任何标签。
    const LOGIN_URLS = {
      csdn: 'https://passport.csdn.net/login',
      wechat: 'https://mp.weixin.qq.com/',
      weibo: 'https://passport.weibo.com/sso/signin?entry=miniblog&source=miniblog',
      zhihu: 'https://www.zhihu.com/signin',
      juejin: 'https://juejin.cn/login',
      baijiahao: 'https://baijiahao.baidu.com/',
      cnblogs: 'https://account.cnblogs.com/signin',
      douyin: 'https://creator.douyin.com/',
      xiaohongshu: 'https://www.xiaohongshu.com/login',
      toutiao: 'https://mp.toutiao.com/',
      '51cto': 'https://home.51cto.com/login',
      jianshu: 'https://www.jianshu.com/sign_in',
      segmentfault: 'https://segmentfault.com/user/login',
      oschina: 'https://www.oschina.net/home/login',
      bilibili: 'https://passport.bilibili.com/login',
      netease: 'https://mp.163.com/',
      tencentcloud: 'https://cloud.tencent.com/login',
      aliyun: 'https://account.aliyun.com/login/login.htm',
    };
    const health = await daemonGet('/health', 3000);
    if (!health || health.ok !== true) {
      out({ ok: false, error: '本地桥未运行：先执行 srvprice-client start' });
      return 6;
    }
    const want = [];
    for (const v of vals('--platforms')) {
      for (const p of String(v).split(',')) if (p.trim()) want.push(p.trim());
    }
    const list = want.length ? want : Object.keys(LOGIN_URLS);
    const results = [];
    for (const p of list) {
      const url = LOGIN_URLS[p];
      if (!url) { results.push({ platform: p, ok: false, error: '未知平台' }); continue; }
      const r = await daemonExec({
        step_id: 'open-login-' + p,
        do: { action: 'open', url, new_tab: true },
        verify: { text: '' }, fail_when: {},
      }, 60000);
      results.push({ platform: p, url, ok: !!(r && r.ok),
                     detail: (r && (r.detail || r.error)) || '' });
      await new Promise((res) => setTimeout(res, 350));
    }
    out({ ok: results.every((r) => r.ok), opened: results.filter((r) => r.ok).length,
          total: results.length, results });
    return 0;
  }

  if (cmd === 'article' && args[1] === 'collect-stats') {
    // 节点侧发布数据采集：打开创作后台 → 取页面文本 → 按标题定位 → 抽取审核/阅读/违规
    // → POST /api/publications/{id}/stats。平台选择器配置在 stats/platforms.json。
    const pubToken = process.env.PUBLISHER_TOKEN || '';
    if (!pubToken) { out({ ok: false, error: '缺少 PUBLISHER_TOKEN' }); return 2; }
    const health = await daemonGet('/health', 3000);
    if (!health || health.ok !== true) { out({ ok: false, error: '本地桥未运行：先执行 srvprice-client start' }); return 6; }
    const cfgPath = path.join(__dirname, '..', 'stats', 'platforms.json');
    let scfg = {};
    try { scfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); }
    catch (e) { out({ ok: false, error: 'stats/platforms.json 读取失败：' + e.message }); return 2; }
    const base = String(val('--base', process.env.PUBLISHER_BASE || 'https://pub.xgeo.asia'));
    const baseOk = (() => {
      try {
        const u = new URL(base);
        return u.protocol === 'https:' || ['127.0.0.1', 'localhost'].includes(u.hostname);
      } catch (_) { return false; }
    })();
    if (!baseOk) {
      out({ ok: false, error: 'PUBLISHER_BASE 必须是 https（本机调试可用 127.0.0.1）' });
      return 2;
    }
    const pub = createPublisherClient({ baseUrl: base, token: pubToken });
    const only = vals('--platforms').flatMap((v) => String(v).split(','))
      .map((v) => v.trim()).filter(Boolean);
    const limit = Number(val('--limit', '300'));
    const maxPer = Number(val('--max', '40'));
    const dry = has('--dry-run');
    let pubs;
    try { pubs = await pub.listPublications({ limit }); }
    catch (e) { out({ ok: false, error: '拉取 publications 失败：' + e.message }); return 6; }
    // 同一平台同一标题只认最新一条，避免重试留下的历史行被重复回填。
    // 列表接口不保证顺序，显式按发布时间倒序，别把统计写到旧记录上。
    const pubTime = (p) => Date.parse(p.published_at || p.created_at || '') || 0;
    const ordered = (pubs || []).slice().sort((a, b) => pubTime(b) - pubTime(a));
    const byPlat = {};
    const seenTitle = {};
    for (const p of ordered) {
      if (!p || !p.platform) continue;
      if (only.length && !only.includes(p.platform)) continue;
      const tkey = p.platform + '|' + String(p.article_title || '').trim();
      if (seenTitle[tkey]) continue;
      seenTitle[tkey] = true;
      (byPlat[p.platform] = byPlat[p.platform] || []).push(p);
    }
    const OUT_TITLE_LEN = 30;
    const DEVTO_KEY_LEN = 20;
    const DEFAULT_PAGE_WAIT = 7000;
    const DEFAULT_CLICK_DELAY = 5000;
    const CLICK_GAP = 1500;
    // 平台驳回原因沉淀成候选词，人工确认后再升级进 lexicon（不自动改投放策略）。
    const candidateFile = (() => {
      const pub = path.join(__dirname, '..', '..', 'publisher-live', 'content', 'forbidden_candidates.json');
      try { if (fs.existsSync(path.dirname(pub))) return pub; } catch (_) {}
      return path.join(__dirname, '..', 'stats', 'forbidden_candidates.json');
    })();
    const recordCandidate = (plat, violation, page) => {
      const msg = String(violation || '').trim();
      if (!msg) return;
      let data = { candidates: [] };
      try { data = JSON.parse(fs.readFileSync(candidateFile, 'utf8')); } catch (_) {}
      const key = plat + '|' + msg;
      if ((data.candidates || []).some((c) => c && c.key === key)) return;
      data.candidates = (data.candidates || []).concat([{
        key, platform: plat, message: msg,
        page: String(page || ''), at: new Date().toISOString(),
      }]).slice(-200);
      data.updated_at = new Date().toISOString();
      try {
        fs.mkdirSync(path.dirname(candidateFile), { recursive: true });
        fs.writeFileSync(candidateFile, JSON.stringify(data, null, 2) + '\n');
      } catch (_) {}
    };
    // 建 row + 回填统计（列表页 / 逐篇 / API 四种分支共用）。
    const commitStat = async (p, ext, raw) => {
      const row = {
        pid: p.id,
        title: String(p.article_title || '').trim().slice(0, OUT_TITLE_LEN),
        audit_status: ext.audit,
        view_count: ext.views,
        violation_reason: ext.violation || '',
      };
      if (ext.violation) recordCandidate(p.platform, ext.violation, raw && raw.page);
      if (!dry) {
        try {
          await pub.publicationStats(p.id, {
            audit_status: ext.audit, view_count: ext.views,
            violation_reason: ext.violation || null, raw,
          });
        } catch (e) { row.error = e.message; }
      }
      return row;
    };
    const results = [];
    for (const [plat, list] of Object.entries(byPlat)) {
      const sc = (scfg.platforms || {})[plat];
      if (!sc || !sc.enabled || !sc.url) { results.push({ platform: plat, skipped: 'no config' }); continue; }
      // API 模式：没有后台页可采的平台（dev.to / freemodel 自有博客）。
      if (sc.api) {
        const statsapi = require('../lib/statsapi');
        const rows = [];
        if (sc.api === 'devto') {
          const token = process.env.DEVTO_API_KEY || '';
          if (!token) { results.push({ platform: plat, error: '缺少 DEVTO_API_KEY' }); continue; }
          let arts;
          try { arts = await statsapi.devtoArticles(token, sc.url); }
          catch (e) { results.push({ platform: plat, error: 'dev.to API 失败：' + e.message }); continue; }
          const keyOf = (t) => stats.normText(t).toLowerCase().slice(0, DEVTO_KEY_LEN);
          const byUrl = new Map(arts.map((a) => [String(a.url || ''), a]));
          const byTitle = new Map(arts.map((a) => [keyOf(a.title), a]));
          for (const p of list.slice(0, maxPer)) {
            const title = String(p.article_title || '').trim();
            const a = byUrl.get(String(p.url || '')) || byTitle.get(keyOf(title));
            if (!a) { rows.push({ pid: p.id, title: title.slice(0, OUT_TITLE_LEN), miss: true }); continue; }
            const views = a.page_views_count != null ? Number(a.page_views_count) : null;
            rows.push(await commitStat(p, {
              audit: a.published === false ? 'under_review' : 'passed',
              views, violation: '',
            }, { source: 'api', page: sc.url,
                 reactions: a.public_reactions_count, comments: a.comments_count,
                 url: a.url }));
          }
        } else if (sc.api === 'freemodel_blog') {
          // 静态博客没有阅读统计，只能确认页面存在且标题对得上。
          for (const p of list.slice(0, maxPer)) {
            const title = String(p.article_title || '').trim();
            const url = String(p.url || '').trim();
            if (!title || !url) continue;
            let r;
            try { r = await statsapi.fetchHtml(url, { originHost: sc.origin_host }); }
            catch (e) { rows.push({ pid: p.id, title: title.slice(0, OUT_TITLE_LEN), error: e.message }); continue; }
            const key = stats.normText(title).toLowerCase().slice(0, 12);
            const hit = r.status === 200 && stats.normText(r.body).toLowerCase().includes(key);
            if (!hit) { rows.push({ pid: p.id, title: title.slice(0, OUT_TITLE_LEN), miss: true, http: r.status }); continue; }
            rows.push(await commitStat(p, { audit: 'passed', views: null, violation: '' },
              { source: 'api', page: url, http: r.status }));
          }
        } else {
          results.push({ platform: plat, error: '未知 api 模式：' + sc.api });
          continue;
        }
        results.push({ platform: plat, mode: 'api',
                       matched: rows.filter((x) => !x.miss && !x.error).length,
                       rows: rows.slice(0, 5) });
        continue;
      }
      // 逐篇模式：没有可用的「我的文章」列表页时，直接用台账里的已发布 URL 打开文章页取数。
      if (sc.url_from_record) {
        const rows = [];
        for (const p of list.slice(0, maxPer)) {
          const title = String(p.article_title || '').trim();
          const url = String(p.url || '').trim();
          if (!title || !url) continue;
          if (!stats.isPublicHttpsUrl(url)) {
            rows.push({ pid: p.id, title: title.slice(0, OUT_TITLE_LEN), error: 'url 不是公网 https，已跳过' });
            continue;
          }
          const rr = await daemonExec({
            step_id: 'stats-rec-' + plat,
            do: { action: 'open', url, new_tab: true },
            verify: { text: '' }, fail_when: {},
          }, 60000);
          if (!rr || !rr.ok) { rows.push({ pid: p.id, title: title.slice(0, OUT_TITLE_LEN), error: 'open failed' }); continue; }
          const tid = stats.parseTabId(rr.detail);
          await new Promise((res) => setTimeout(res, Number(val('--page-wait', String(DEFAULT_PAGE_WAIT)))));
          const pr = await probePageTexts();
          if (tid) await daemonCloseTabs([tid]);
          if (!pr.ok) { rows.push({ pid: p.id, title: title.slice(0, OUT_TITLE_LEN), error: 'probe 失败：' + pr.error }); continue; }
          const ext = stats.extractStats(sc, stats.makeSegs(pr.texts), title);
          if (!ext) { rows.push({ pid: p.id, title: title.slice(0, OUT_TITLE_LEN), miss: true }); continue; }
          rows.push(await commitStat(p, ext, { source: 'browser', page: url }));
        }
        results.push({ platform: plat, mode: 'record_url',
                       matched: rows.filter((x) => !x.miss && !x.error).length,
                       rows: rows.slice(0, 5) });
        continue;
      }
      const r = await daemonExec({
        step_id: 'stats-open-' + plat,
        do: { action: 'open', url: sc.url, new_tab: true },
        verify: { text: '' }, fail_when: {},
      }, 60000);
      if (!r || !r.ok) { results.push({ platform: plat, error: (r && r.error) || 'open failed' }); continue; }
      const tabId = stats.parseTabId(r.detail);
      // 部分平台的「已发布列表」在二级 tab 后才渲染（掘金/B站/小红书），先按配置点一下再取文本。
      // 开页后立刻点会扑空（DOM 还没渲染），先等页面稳定。
      if ((sc.clicks || []).length) {
        await new Promise((res) => setTimeout(res,
          Number(val('--click-delay', String(sc.click_delay || DEFAULT_CLICK_DELAY)))));
      }
      const clickLog = [];
      let fail = '';
      for (const c of (sc.clicks || [])) {
        const cd = typeof c === 'string' ? { text: c } : c;
        if (!cd || !cd.text) continue;
        // 创作后台是 SPA，click_delay 后导航可能还没渲染完（B站/微博实测会扑空）。
        // 点空不算立即失败：在 click_retry_ms 窗口内重试，仍找不到才报错。
        let cr = null;
        const retryUntil = Date.now() + Number(val('--click-retry-ms', String(sc.click_retry_ms || 30000)));
        let attempts = 0;
        for (;;) {
          attempts += 1;
          cr = await daemonExec({
            step_id: 'stats-click-' + plat,
            do: { action: 'dom_click', text: String(cd.text) },
            verify: { text: '' }, fail_when: {},
          }, 30000);
          if ((cr && cr.ok) || Date.now() >= retryUntil) break;
          await new Promise((res) => setTimeout(res, 3000));
        }
        clickLog.push({ text: cd.text, ok: !!(cr && cr.ok), attempts,
                        error: (cr && !cr.ok && cr.error) || '' });
        // 点空还继续取文本，会拿“点之前”的页面去匹配（例如微博草稿页），宁可报错也别回填。
        if (!cr || !cr.ok) { fail = '点击失败：' + cd.text; break; }
        await new Promise((res) => setTimeout(res, Number(cd.wait != null ? cd.wait : CLICK_GAP)));
      }
      if (fail) {
        if (tabId) await daemonCloseTabs([tabId]);
        results.push({ platform: plat, error: fail, clicks: clickLog });
        continue;
      }
      // 后台页是动态渲染的，开页后等几秒再取文本，否则拿到空壳。
      await new Promise((res) => setTimeout(res, Number(val('--page-wait', String(DEFAULT_PAGE_WAIT)))));
      // 每个 tab 的文本单独保存：拼在一起会让上一 tab 的行吃到下一 tab 的「未通过」。
      const firstProbe = await probePageTextsRetry();
      if (!firstProbe.ok) {
        if (tabId) await daemonCloseTabs([tabId]);
        results.push({ platform: plat, error: 'probe 失败：' + firstProbe.error, clicks: clickLog });
        continue;
      }
      const pageTexts = [firstProbe.texts.join(' ')];
      // 状态按 tab 分页的平台（51CTO 待审核/未通过/公开）：逐个 tab 点开各取一份文本。
      for (const t of (sc.tabs || [])) {
        const td = typeof t === 'string' ? { text: t } : t;
        if (!td || !td.text) continue;
        const cr = await daemonExec({
          step_id: 'stats-tab-' + plat,
          do: { action: 'click', match: { text: String(td.text) } },
          verify: { text: '' }, fail_when: {},
        }, 30000);
        clickLog.push({ tab: td.text, ok: !!(cr && cr.ok) });
        if (!cr || !cr.ok) { fail = '筛选 tab 点击失败：' + td.text; break; }
        await new Promise((res) => setTimeout(res, Number(td.wait != null ? td.wait : 1800)));
        const pr = await probePageTextsRetry();
        if (!pr.ok) { fail = 'probe 失败：' + pr.error; break; }
        pageTexts.push(pr.texts.join(' '));
      }
      // 虚拟滚动列表（知乎内容管理）只渲染可视区，往下滚几次各取一份文本。
      for (let i = 0; !fail && i < Number(sc.scroll_rounds || 0); i++) {
        await daemonExec({
          step_id: 'stats-scroll-' + plat,
          do: { action: 'scroll', y: Number(sc.scroll_y || 900) },
          verify: { text: '' }, fail_when: {},
        }, 20000);
        await new Promise((res) => setTimeout(res, Number(sc.scroll_wait || 1500)));
        const pr = await probePageTextsRetry();
        if (!pr.ok) { fail = 'probe 失败：' + pr.error; break; }
        pageTexts.push(pr.texts.join(' '));
      }
      if (fail) {
        if (tabId) await daemonCloseTabs([tabId]);
        results.push({ platform: plat, error: fail, clicks: clickLog });
        continue;
      }
      // 平台标题经常被截断/加空格，用去空白后的前 12 字做前缀匹配。
      const segs = stats.makeSegs(pageTexts);
      const outRows = [];
      for (const p of list.slice(0, maxPer)) {
        const title = String(p.article_title || '').trim();
        if (!title) continue;
        const ext = stats.extractStats(sc, segs, title);
        if (!ext) continue;
        outRows.push(await commitStat(p, ext, { source: 'browser', page: sc.url }));
      }
      if (tabId) await daemonCloseTabs([tabId]);
      results.push({ platform: plat, matched: outRows.filter((x) => !x.error).length,
                     clicks: clickLog.length ? clickLog : undefined,
                     rows: outRows.slice(0, 5) });
    }
    // 有任何平台/行级错误就返回失败：否则计划任务永远显示绿灯，登录墙/权限问题会被当成“没数据”。
    const anyError = results.some((r) => r.error ||
      (r.rows || []).some((x) => x.error));
    out({ ok: !anyError, dry_run: dry, platforms: results.length, results });
    return anyError ? 5 : 0;
  }

  if (cmd === 'article' && args[1] === 'dump-stats-page') {
    // 校准用：打开平台创作后台，抓页面文本/URL，供更新 stats/platforms.json 的规则。
    const plat = String(val('--platform', args[2] || '') || '');
    const cfgPath = path.join(__dirname, '..', 'stats', 'platforms.json');
    const scfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const sc = (scfg.platforms || {})[plat];
    if (!plat || !sc || !sc.url) { out({ ok: false, error: '缺 --platform 或该平台未配置 url' }); return 2; }
    const url = String(val('--url', sc.url));
    const health = await daemonGet('/health', 3000);
    if (!health || health.ok !== true) { out({ ok: false, error: '本地桥未运行' }); return 6; }
    const r = await daemonExec({
      step_id: 'dump-open', do: { action: 'open', url, new_tab: true },
      verify: { text: '' }, fail_when: {},
    }, 60000);
    if (!r || !r.ok) { out({ ok: false, error: (r && r.error) || 'open failed' }); return 5; }
    const tabId = stats.parseTabId(r.detail);
    // 校准点击：--click "已发布" 可重复；未给时用平台配置里的 clicks。
    const clicks = vals('--click').length ? vals('--click')
      : (sc.clicks || []).map((c) => (typeof c === 'string' ? c : c && c.text)).filter(Boolean);
    // 开页后 DOM 未渲染时点会扑空，先等页面稳定。
    if (clicks.length) await new Promise((res) => setTimeout(res,
      Number(val('--click-delay', String(sc.click_delay || 5000)))));
    const clickLog = [];
    let fail = '';
    for (const text of clicks) {
      const cr = await daemonExec({
        step_id: 'dump-click', do: { action: 'dom_click', text: String(text) },
        verify: { text: '' }, fail_when: {},
      }, 30000);
      clickLog.push({ text, ok: !!(cr && cr.ok), error: (cr && !cr.ok && cr.error) || '' });
      if (!cr || !cr.ok) { fail = '点击失败：' + text; break; }
      await new Promise((res) => setTimeout(res, 1800));
    }
    // 与 collect-stats 用同一套采样：开页等待 → 逐 tab → 滚动，校准看到的才是采集用的那几屏。
    const pageTexts = [];
    let frames = [];
    if (!fail) {
      await new Promise((res) => setTimeout(res, Number(val('--wait', '5000'))));
      const pr = await probePageTexts();
      if (!pr.ok) fail = 'probe 失败：' + pr.error;
      else { pageTexts.push(pr.texts.join(' ')); frames = pr.frames; }
    }
    for (const t of (sc.tabs || [])) {
      if (fail) break;
      const td = typeof t === 'string' ? { text: t } : t;
      if (!td || !td.text) continue;
      const cr = await daemonExec({
        step_id: 'dump-tab', do: { action: 'click', match: { text: String(td.text) } },
        verify: { text: '' }, fail_when: {},
      }, 30000);
      clickLog.push({ tab: td.text, ok: !!(cr && cr.ok) });
      if (!cr || !cr.ok) { fail = '筛选 tab 点击失败：' + td.text; break; }
      await new Promise((res) => setTimeout(res, Number(td.wait != null ? td.wait : 1800)));
      const pr = await probePageTexts();
      if (!pr.ok) { fail = 'probe 失败：' + pr.error; break; }
      pageTexts.push(pr.texts.join(' '));
    }
    for (let i = 0; !fail && i < Number(sc.scroll_rounds || 0); i++) {
      await daemonExec({
        step_id: 'dump-scroll', do: { action: 'scroll', y: Number(sc.scroll_y || 900) },
        verify: { text: '' }, fail_when: {},
      }, 20000);
      await new Promise((res) => setTimeout(res, Number(sc.scroll_wait || 1500)));
      const pr = await probePageTexts();
      if (!pr.ok) { fail = 'probe 失败：' + pr.error; break; }
      pageTexts.push(pr.texts.join(' '));
    }
    if (!has('--keep') && tabId) await daemonCloseTabs([tabId]);
    const chars = Number(val('--chars', '4000'));
    const framesOut = frames.map((f) => ({
      url: f.url, title: f.title,
      text: String(f.text_sample || '').slice(0, chars),
    }));
    out({ ok: !fail, error: fail || undefined, platform: plat, page: url, kept: has('--keep'),
          clicks: clickLog.length ? clickLog : undefined,
          pages: pageTexts.length ? pageTexts.map((t) => t.slice(0, chars)) : undefined,
          frames: framesOut });
    return fail ? 5 : 0;
  }

  if (cmd === 'article' && args[1] === 'mcp-doctor') {
    // 启动前置自检：本机 daemon 扩展 + MCP 桥扩展必须同时在线；
    // 两者装在不同 Chrome 时，登录页登录后 MCP 仍会判未登录。
    const mcpToken = process.env.CSDN_PUBLISH_MCP_TOKEN || '';
    const mcpUrl = String(process.env.CSDN_PUBLISH_MCP_URL || 'http://127.0.0.1:3721');
    const health = await daemonGet('/health', 3000);
    const daemonOk = !!(health && health.ok);
    if (!mcpToken) {
      out({ ok: false, error: '缺少 CSDN_PUBLISH_MCP_TOKEN（用 vault 注入）' });
      return 2;
    }
    const mcp = createMcpBridge({ baseUrl: mcpUrl, token: mcpToken });
    let status;
    try {
      status = await mcp.status();
    } catch (e) {
      out({ ok: false, local_bridge: { connected: daemonOk },
            mcp: { url: mcpUrl, connected: false, error: e.message },
            hint: '先启动 npx -y csdn-article-sync-mcp（或计划任务 srvprice-csdn-mcp）' });
      return 5;
    }
    let authed = 0;
    let count = 0;
    try {
      const lp = await mcp.listPlatforms(false);
      const arr = Array.isArray(lp) ? lp : (lp.platforms || []);
      count = arr.length;
      authed = arr.filter((p) => p && p.authenticated).length;
    } catch (_) { /* 平台列表失败不影响连通性判定 */ }
    const ok = daemonOk && !!status.connected;
    out({
      ok,
      local_bridge: { connected: daemonOk },
      mcp: { url: mcpUrl, connected: !!status.connected, instanceId: status.instanceId },
      platforms: { count, authenticated: authed },
      hint: ok ? '本地桥与 CSDN MCP 都在线；v0.1.82 起同一个扩展即可（确认扩展和 MCP 在同一个 Chrome profile）'
        : (daemonOk ? 'srvprice 扩展在线，但 MCP 同步助手未连接：检查扩展 MCP 开关与 token'
                    : 'srvprice 本地扩展未连接：先启动 srvprice-client / 打开 Chrome'),
    });
    return ok ? 0 : 5;
  }

  if (cmd === 'article' && args[1] === 'mcp-worker') {
    const pubToken = process.env.PUBLISHER_TOKEN || '';
    const mcpToken = process.env.CSDN_PUBLISH_MCP_TOKEN || '';
    if (!pubToken || !mcpToken) {
      out({
        ok: false,
        error: '缺少 token：请用 vault 注入 PUBLISHER_TOKEN 与 CSDN_PUBLISH_MCP_TOKEN',
        how: 'vault-cli run CSDN_PUBLISH_MCP_TOKEN "vault-cli run PUBLISHER_TOKEN \"node bin/srvprice-client.js article mcp-worker\""',
      });
      return 2;
    }
    const health = await daemonGet('/health', 3000);
    if (!health || health.ok !== true) {
      out({ ok: false, error: '本地桥未运行：先执行 srvprice-client start' });
      return 6;
    }
    const base = String(val('--base', process.env.PUBLISHER_BASE || 'https://pub.xgeo.asia'));
    const mcpUrl = String(process.env.CSDN_PUBLISH_MCP_URL || 'http://127.0.0.1:3721');
    const pub = createPublisherClient({ baseUrl: base, token: pubToken });
    const mcp = createMcpBridge({ baseUrl: mcpUrl, token: mcpToken });
    let st;
    try { st = await mcp.status(); } catch (e) {
      out({ ok: false, error: 'MCP 桥不可达：' + e.message, hint: '先启动 npx -y csdn-article-sync-mcp' });
      return 5;
    }
    if (!st.connected) {
      out({ ok: false, error: 'CSDN 同步助手扩展未连到 MCP：在扩展设置里启用 MCP，并保持普通 http(s) 标签页' });
      return 5;
    }
    const platforms = [];
    for (const v of vals('--platforms')) {
      for (const p of String(v).split(',')) if (p.trim()) platforms.push(p.trim());
    }
    const opts = {
      pub,
      mcp,
      workerId: String(val('--worker-id', 'local-' + Date.now().toString(36))),
      nodeId: String(val('--node-id', process.env.SRVPRICE_NODE_ID || '')),
      version: 'srvprice-client',
      leaseSeconds: Number(val('--lease-seconds', '600')),
      intervalSec: Number(val('--interval', '15')),
      maxAttempts: Number(val('--max-attempts', '3')),
      draftOnly: has('--draft-only'),
      autoPublish: has('--auto-publish'),
      forceRepublish: has('--force-republish'),
      keepTabs: has('--keep-tabs'),
      openDrafts: !has('--no-open-drafts'),
      accountIds: vals('--account-ids').flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean),
      platforms: platforms.length ? platforms : null,
      trustAuth: vals('--trust-auth').flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean),
      flowsDir: cfg.flowsDir(),
      runFlow,
      bridge: {
        connected: () => true,
        exec: (step, timeoutMs) => daemonExec(step, timeoutMs || 60000),
        waitHuman: (step, ctx) => waitHumanGate('MCP 发布', step, ctx),
      },
      log: (m) => console.log(m),
      once: has('--once'),
    };
    try {
      const r = await mcpworker.loop(opts);
      out(Object.assign({ base, mcp: mcpUrl, worker_id: opts.workerId }, r));
      return 0;
    } catch (e) {
      out({ ok: false, error: e.message });
      return 6;
    }
  }

  if (cmd === 'plugin' && args[1] === 'guide') {
    // 用 bridge 把「装插件」这件事引导到用户自己的浏览器里：
    // 打开官方入口页 → 右下角卡片给步骤 → 用户装完点「我已完成」→ 打开商店页确认。
    const target = String(args[2] || 'csdn-sync');
    if (target !== 'csdn-sync') {
      console.log('目前只支持 csdn-sync');
      return 2;
    }
    const syncUrl = 'https://sync.csdn.net/';
    const storeUrl = 'https://chromewebstore.google.com/detail/ncjocoihljjgjgopejkmcjbgaeaaomjj';
    const exec = async (step, timeoutMs) => daemonExec(step, timeoutMs || 60000);
    const r = await exec({
      step_id: 'open_sync',
      do: { action: 'open', url: syncUrl, new_tab: true },
      verify: { text: '同步|安装|Chrome|CSDN', timeout_ms: 20000 },
      fail_when: {}
    });
    if (!r.ok) { out({ ok: false, step: 'open_sync', error: r.error }); return 6; }
    // 固定 id：重跑/换标签页重弹卡片时，ack 还落在同一个 localStorage 键上
    const gateId = 'plugin-guide-csdn-sync';
    const shown = await daemonExec({
      step_id: 'guide',
      do: {
        action: 'prompt',
        id: gateId,
        title: '安装 CSDN 同步助手',
        message: '① 在本页点「安装」/「添加到 Chrome」\n② 浏览器弹窗点「添加扩展程序」\n③ 装好后点下面按钮\n（本页没有安装按钮时，按终端里给的商店链接装）'
      }
    }, 15000);
    if (!shown.ok) { out({ ok: false, step: 'guide', error: shown.error }); return 6; }
    console.log('[guide] 已在 sync.csdn.net 弹出引导卡片；商店页：' + storeUrl);
    console.log('[guide] 等你装完点卡片上的「我已完成」…');
    const deadline = Date.now() + 600000;
    let acked = false;
    while (Date.now() < deadline) {
      await new Promise((r2) => setTimeout(r2, 1500));
      const a = await daemonExec({ step_id: 'ack', do: { action: 'ack_status', id: gateId } }, 8000);
      if (a.ok && a.detail && a.detail.acked) { acked = true; break; }
    }
    await daemonExec({ step_id: 'dismiss', do: { action: 'prompt', id: gateId, dismiss: true } }, 8000);
    if (!acked) { out({ ok: false, error: '等待安装确认超时' }); return 6; }
    // 装完打开商店页，方便核对版本/权限
    await exec({
      step_id: 'open_store',
      do: { action: 'open', url: storeUrl, new_tab: true },
      verify: { text: '' },
      fail_when: {}
    });
    out({
      ok: true,
      installed_ack: true,
      next: [
        '点扩展图标 → 设置 → MCP 服务 → 复制 Token',
        '把 Token 存进 vault（我可以给你 vault 命令）',
        '之后用 CSDN_PUBLISH_MCP_TOKEN 跑 csdn-article-sync-mcp 探测/同步'
      ]
    });
    return 0;
  }

  if (cmd === 'overlay') {
    const FLAGS = new Set(['--title', '--status', '--ack', '--id']);
    const parts = [];
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (FLAGS.has(a)) { i++; continue; }
      if (a.startsWith('--')) continue;
      parts.push(a);
    }
    const payload = {
      title: val('--title', 'srvprice 客户端'),
      status: val('--status', 'running'),
      ack: val('--ack', ''),
      id: val('--id', ''),
      message: parts.join(' ')
    };
    const r = await daemonOverlay(payload);
    out(r);
    return r.ok ? 0 : 6;
  }

  if (cmd === 'ack') {
    const ack = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port: cfg.defaultPort(), path: '/ack', timeout: 3000 }, (res) => {
        let b = '';
        res.on('data', (d) => { b += d; });
        res.on('end', () => { try { resolve(JSON.parse(b)); } catch (_) { resolve(null); } });
      }).on('error', () => resolve(null));
    });
    out(ack || { ok: false, error: '连不上本地桥' });
    return 0;
  }

  if (cmd === 'list') {
    // 多地域进度：TTY 下原地刷新；非 TTY 写 JSONL 到 stderr（stdout 保持纯 JSON）
    const onProgress = has('--no-progress') ? undefined : (p) => {
      const text = `[${p.provider}] 正在查第 ${p.done}/${p.total} 个地域${p.region ? '（' + p.region + '）' : ''}`;
      if (process.stderr.isTTY) process.stderr.write('\r' + text + '      ');
      else process.stderr.write(JSON.stringify(Object.assign({ level: 'progress' }, p)) + '\n');
    };
    const res = await listHosts({ provider: val('--provider'), onProgress });
    if (process.stderr.isTTY) process.stderr.write('\r' + ' '.repeat(64) + '\r');
    if (has('--json') || !process.stdout.isTTY) {
      out(res);
      return res.errors.length ? 5 : 0;
    }
    console.log(`共 ${res.items.length} 台：`);
    for (const it of res.items) {
      console.log(`  ${it.id}  ${it.status}  ${it.public_ipv4 || '-'}  ${it.region || '-'}`);
    }
    if (res.errors.length) {
      console.log('未接通：' + res.errors.map((e) => e.provider).join(', '));
    }
    return res.errors.length ? 5 : 0;
  }

  // ---- 站点数据（只读，公开接口）：周快照 / 域名比价 ----
  if (cmd === 'prices') {
    const timeoutMs = Number(val('--timeout', 20000)) || 20000;
    let s;
    try { s = await site.snapshot({ timeoutMs }); }
    catch (e) { console.error(e.message); return 4; }
    const vendor = val('--vendor');
    // --vendor 收的是 CLI 的厂商 id（aliyun），快照里是人读名字（阿里云）
    const labels = {
      aliyun: '阿里云', tencent: '腾讯云', baidu: '百度云', jdcloud: '京东云',
      ctyun: '天翼云', ucloud: 'UCloud', west: '西部数码', volcengine: '火山引擎',
      aws: 'AWS', digitalocean: 'DigitalOcean', vultr: 'Vultr', linode: 'Linode', hcloud: 'Hetzner'
    };
    let items = s.items;
    if (vendor) {
      const label = labels[vendor] || vendor;
      items = items.filter((i) => String(i.vendor) === label || String(i.vendor).includes(vendor));
    }
    if (has('--verified')) items = items.filter((i) => i.verified_this_week);
    if (has('--json')) {
      out(Object.assign({}, s, { items }));
      return 0;
    }
    console.log(`快照 ${s.as_of || '?'}（生成 ${s.generated_at || '?'}），${items.length} 条` +
      (s.counts ? `｜本周已复核 ${s.counts.verified_this_week}/${s.counts.items}` : ''));
    for (const it of items) {
      const flag = it.verified_this_week ? '' : `  [值来自 ${it.source_date || '旧'}，本周未复核]`;
      console.log(`  ${it.vendor} ${it.product} ${it.spec} — ${it.price}` +
        (it.price_type ? `（${it.price_type}）` : '') + flag);
    }
    return 0;
  }

  if (cmd === 'compare') {
    const domain = args.slice(1).find((a) => !String(a).startsWith('--'));
    if (!domain) { console.log('用法：compare <domain> [--json]'); return 2; }
    const timeoutMs = Number(val('--timeout', 20000)) || 20000;
    let r;
    try { r = await site.compare(domain, { timeoutMs }); }
    catch (e) { console.error(e.message); return 4; }
    if (has('--json')) { out(r); return 0; }
    console.log(`${r.domain}（实时比价 ${r.generated_at || ''}）`);
    const money = (cny, raw, cur) => cny != null ? `¥${cny}`
      : raw == null ? '—' : `${cur === 'USD' ? '$' : (cur || '')}${raw}`;
    for (const c of r.channels) {
      const first = money(c.cny_first, c.first, c.currency);
      const renew = money(c.cny_renew, c.renew, c.currency);
      console.log(`  ${c.name}  首年 ${first}  续费 ${renew}${c.verified ? '' : '（未核实）'}`);
    }
    return 0;
  }

  // ---- 建站方案（建小站公开接口，只读）：选型 / 收款 / 检查清单 / 流程 ----
  if (cmd === 'site') {
    const sub = args[1];
    if (sub !== 'guide') {
      console.log('用法：site guide --subject <mainland|hk|overseas|unsure> --goal <store|show|blog|docs|cn|ai> [--country US] [--json]');
      return 2;
    }
    const timeoutMs = Number(val('--timeout', 20000)) || 20000;
    let r;
    try {
      r = await require('../lib/siteguide').guide({
        subject: val('--subject'),
        goal: val('--goal'),
        subject_type: val('--subject-type'),
        country: val('--country'),
        timeoutMs,
      });
    } catch (e) { console.error(e.message); return 4; }
    if (has('--json')) {
      const payload = Object.assign({}, r);
      delete payload.text;
      out(payload);
      return 0;
    }
    console.log(r.text);
    return 0;
  }

  // ---- 购买 pipeline：选机 → 确认 → 付款（人工）→ 接进列表 ----
  if (cmd === 'purchase') {
    const sub = args[1];
    const planId = args[2] && !String(args[2]).startsWith('--') ? args[2] : val('--id');
    try {
      if (sub === 'list') {
        const r = purchase.listPlans({ provider: val('--provider') });
        if (has('--json')) { out(r); return 0; }
        console.log(`共 ${r.total} 个套餐：`);
        for (const it of r.items) {
          console.log(`  ${it.id}  ${it.provider_label || it.provider}  ${it.name}`);
        }
        return 0;
      }
      if (sub === 'show' || sub === 'get') {
        if (!planId) { console.log('用法：purchase show <plan-id>（套餐 ID 用 purchase list 看）'); return 2; }
        const { plan, warnings } = purchase.getPlan(planId);
        if (has('--json')) { out({ plan, warnings }); return 0; }
        printPlan(plan, warnings);
        return 0;
      }
      if (sub === 'open') {
        if (!planId) { console.log('用法：purchase open <plan-id> --yes'); return 2; }
        const { plan, warnings } = purchase.getPlan(planId);
        const buy = purchase.getBuy(planId);
        if (!has('--yes')) {
          printPlan(plan, warnings);
          console.log('');
          console.log('购买入口：' + buy.url);
          console.log('打开厂商页面需要显式确认：加 --yes 重跑（只打开官网，不代下单、不收款）。');
          return 7;
        }
        // 买前基线：记下当前资源，买完用 done 对差集
        const before = await listHosts({ provider: plan.provider });
        purchase.recordBefore(planId, plan.provider, before.items.map((i) => i.id));
        const opened = purchase.openBuy(planId);
        out({ ok: true, plan_id: planId, url: opened.url, provider: plan.provider, before_count: before.items.length });
        console.log('');
        console.log('已在浏览器打开厂商页面。接下来全部由你完成：');
        console.log('  1) 注册/登录（人工）  2) 实名/备案（人工）  3) 付款（人工）');
        console.log(`  4) 买完回来跑：node bin/srvprice-client.js purchase done ${planId}`);
        return 0;
      }
      if (sub === 'done') {
        if (!planId) { console.log('用法：purchase done <plan-id>'); return 2; }
        const before = purchase.takeBefore(planId);
        if (!before) {
          console.log(`没有 ${planId} 的买前基线：先跑 purchase open ${planId} --yes`);
          return 4;
        }
        const after = await listHosts({ provider: before.provider });
        const seen = new Set(before.ids);
        const fresh = after.items.filter((i) => !seen.has(i.id));
        out({ plan_id: planId, provider: before.provider, new_instances: fresh, total_now: after.items.length });
        if (fresh.length) {
          console.log('');
          console.log('新机器已出现在列表。下一步：');
          console.log(`  开端口：node bin/srvprice-client.js say "给 ${before.provider} 开 22 端口给 <你的IP>"`);
          console.log('  降价提醒：https://www.srvprice.com/subs/');
        } else {
          console.log('还没看到新机器：厂商侧可能还在开通，稍后重跑 purchase done。');
        }
        return 0;
      }
    } catch (e) {
      console.error(e.message);
      return 4;
    }
    console.log('用法：purchase list [--provider X] | purchase show <plan-id> | purchase open <plan-id> --yes | purchase done <plan-id>');
    return 2;
  }

  // ---- 大模型厂商（phase 3，BYOK）：目录 / 单厂商 / key 验证入库 ----
  if (cmd === 'model') {
    const sub = args[1];
    if (!sub || !['vendors', 'get', 'key', 'support'].includes(sub)) {
      console.log('用法：model vendors [--all] | model get --id <id> | model key list [--all] | model key add|set|status --id <id> | model support [--profile publish|video] [--role R] [--json] [--refresh]');
      return 2;
    }
    if (sub === 'support') {
      // 模型支持包：publish / video 两条线各角色的默认模型、兜底与可用性（随包数据；--refresh 拉远端 canonical）。
      const ms = require('../lib/model_support');
      if (has('--refresh')) {
        const r = await ms.refresh({ url: val('--url') || undefined });
        if (has('--json') && !val('--profile')) { out(r); return r.ok ? 0 : 6; }
        if (!r.ok) console.error('远端刷新失败：' + r.error + '（继续用本地数据）');
        else if (r.updated) console.error(`已更新模型支持包：${r.version}`);
        else console.error(`远端无更新（本地 ${r.version}${r.remote_version ? '，远端 ' + r.remote_version : ''}）`);
      }
      const { data, source } = ms.load();
      const prof = val('--profile');
      const role = val('--role');
      try {
        if (has('--json')) {
          if (prof && role) { out(Object.assign({ source }, ms.resolveRole(prof, role))); return 0; }
          if (prof) { out(ms.payload(prof, { data, source })); return 0; }
          out(Object.assign({ source }, data));
          return 0;
        }
        console.log(ms.text(prof || undefined));
        return 0;
      } catch (e) { console.error(e.message); return 2; }
    }
    if (sub === 'vendors') {
      const list = models.listVendors({ includeUnverified: has('--all') });
      out({ count: list.length, verified_at: models.loadCatalog().verified_at, items: list });
      return 0;
    }
    if (sub === 'get') {
      const id = val('--id');
      if (!id) { console.log('用法：model get --id <vendor-id>'); return 2; }
      try { out({ vendor: models.getVendor(id) }); return 0; }
      catch (e) { console.error(e.message); return 4; }
    }
    // model key list|add|set|status
    const action = args[2];
    const id = val('--id');
    if (!['list', 'add', 'set', 'status'].includes(action)) {
      console.log('用法：model key list [--all] | model key add|set|status --id <vendor-id>');
      return 2;
    }
    if (action === 'list') {
      const vendors = models.listVendors({ includeUnverified: has('--all') });
      const names = await models.vaultListNames();
      const items = vendors.map((v) => {
        const item = models.keyItem(v);
        return { id: v.id, name: v.name, item: item.name, exists: names.has(item.name), verified: v.verified !== false };
      });
      out({ count: items.length, configured: items.filter((x) => x.exists).length, items });
      return 0;
    }
    if (!id) {
      console.log('用法：model key add|set|status --id <vendor-id>');
      return 2;
    }
    let vendor;
    try { vendor = models.getVendor(id); } catch (e) { console.error(e.message); return 4; }
    const item = models.keyItem(vendor);
    if (action === 'status') {
      const names = await models.vaultListNames();
      out({ vendor: id, item: item.name, exists: names.has(item.name) });
      return 0;
    }
    // set：key 只从环境变量或 stdin 读，绝不接受命令行参数
    let key = process.env.SRVPRICE_MODEL_KEY || '';
    if (!key && !process.stdin.isTTY) {
      try { key = fs.readFileSync(0, 'utf8'); } catch (_) { key = ''; }
    }
    key = String(key || '').trim();
    if (!key) {
      console.error('没有拿到 key：用 SRVPRICE_MODEL_KEY 环境变量或 stdin 传入（不接受命令行参数）');
      return 2;
    }
    let resolved;
    try {
      resolved = models.resolveConfig(vendor, {
        workspace_id: val('--workspace-id'),
        region: val('--region'),
        key_type: val('--key-type')
      });
    } catch (e) {
      console.error(e.message);
      return e.code === 'unknown_vendor' ? 4 : 2;
    }
    const vr = await models.verifyKey(vendor, key, resolved);
    if (!vr.ok) {
      out({
        ok: false, vendor: id, reason: 'verify_failed', status: vr.status, error: vr.error,
        note: '验证失败，未保存；请检查 key / 地域 / WorkspaceId / key 类型（百炼 key 按地域绑定）'
      });
      return 5;
    }
    const w = await models.vaultAdd(item, key, 'srvprice client 保存用户自己的模型 key（已验证）');
    out({
      ok: w.ok, vendor: id, item: item.name, masked: models.maskKey(key),
      model_count: vr.model_count, message: w.ok ? null : w.message
    });
    return w.ok ? 0 : 6;
  }

  if (cmd === 'quota' && args[1] === 'summary') {
    // 免费资源总览：可领额度（平台+总量）与免费模型（平台+数量）；MCP 的 srvprice_free_summary 同源。
    const s = require('../lib/free_summary').loadSummary();
    if (has('--json')) out(s);
    else console.log(s.text);
    return 0;
  }

  if (cmd === 'quota' && args[1] === 'push') {
    const file = val('--out') || path.join(cfg.appDir(), 'free-quotas.canonical.json');
    if (!fs.existsSync(file)) { out({ ok: false, error: 'canonical 不存在：' + file }); return 4; }
    const target = val('--target') || 'all';
    const names = target === 'all' ? ['165', '43'] : target.split(',').map((x) => x.trim()).filter(Boolean);
    const r = quotaPush.pushFile(file, names);
    out(Object.assign({ file, target }, r));
    return r.ok ? 0 : 6;
  }

  if (cmd === 'quota' && args[1] === 'reminders') {
    const daysRaw = val('--days');
    const days = daysRaw === '' ? 30 : Number(daysRaw);
    if (!Number.isFinite(days) || days < 0) {
      out({ ok: false, error: '--days 需要非负数字' });
      return 2;
    }
    const r = reminders.buildReminders({ days });
    const file = val('--out') || path.join(cfg.appDir(), 'free-quota-reminders.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(r, null, 2) + '\n');
    let sent = null;
    if (has('--notify')) {
      // 提醒邮件是月付权益：发送前查 srvprice 权益，免费用户只保留站内清单。
      const ent = await require('../lib/marketing_api').entitlement();
      const allowed = !!(ent && ent.ok && ent.features && ent.features.usage_reminders);
      if (!allowed) {
        const up = (ent && (ent.upgrade || (ent.entitlement && ent.entitlement.upgrade))) || {};
        sent = { ok: false, skipped: true, reason: 'pro_required',
                 message: '提醒邮件仅对 srvprice 月付 Pro 开放；本次只写本地提醒清单，不发邮件。',
                 upgrade_url: up.url || 'https://www.srvprice.com/account#plan' };
        console.error(sent.message);
      } else {
        sent = await notifylib.send(r);
      }
    }
    out({ ok: true, file, days: r.days, count: r.count, items: r.items, notify: sent });
    return sent && sent.ok === false && !sent.skipped ? 6 : 0;
  }

  if (cmd === 'quota' && args[1] === 'publish') {
    const check = has('--check');
    const outFile = val('--out') || path.join(cfg.appDir(), 'free-quotas.canonical.json');
    const r = freepub.publish({ check, out: check ? null : outFile });
    if (check) {
      out({ ok: r.ok, errors: r.errors, count: (r.doc && r.doc.items || []).length, stats: r.doc && r.doc.stats });
      return r.ok ? 0 : 1;
    }
    if (!r.ok) { out({ ok: false, errors: r.errors }); return 1; }
    out({ ok: true, out: r.out, count: r.count, stats: r.stats });
    return 0;
  }

  if (cmd === 'quota' && args[1] === 'models') {
    const vendor = val('--vendor');
    if (!vendor) { console.log('用法：quota models --vendor <vendor> [--keep-tab]'); return 2; }
    const catalog = fq.loadCatalog();
    const items = catalog.items.filter((x) => x.vendor === vendor && ['inspect', 'claim', 'free_models'].includes(x.mode));
    if (!items.length) { out({ ok: false, error: '没有匹配的模型清单/领取条目' }); return 4; }
    const results = [];
    for (const item of items) results.push(await fq.runItem(item, { listOnly: true, keepTab: has('--keep-tab'), reuse: has('--reuse') }));
    const ok = results.every((r) => !['open_failed', 'needs_login', 'inspect_failed'].includes(r.status));
    out({ ok, results });
    return ok ? 0 : 5;
  }

  if (cmd === 'quota' && args[1] === 'claim') {
    const catalog = fq.loadCatalog();
    let items = catalog.items;
    const vendor = val('--vendor');
    if (vendor) items = items.filter((x) => x.vendor === vendor);
    const exclude = new Set(String(val('--exclude', '')).split(',').map((x) => x.trim()).filter(Boolean));
    if (exclude.size) items = items.filter((x) => !exclude.has(x.vendor));
    if (!items.length) { out({ ok: false, error: '没有匹配的免费额度条目', catalog: catalog.path }); return 4; }
    if (has('--dry-run')) {
      out({
        catalog: catalog.path,
        items: items.map((x) => ({ vendor: x.vendor, label: x.label, mode: x.mode, claim_url: x.claim_url, notes: x.notes }))
      });
      return 0;
    }
    const results = [];
    const models = vals('--model');
    for (const item of items) {
      if (!['inspect', 'claim', 'free_models'].includes(item.mode)) {
        results.push({ vendor: item.vendor, label: item.label, mode: item.mode, status: 'skipped', reason: item.notes || item.mode });
        continue;
      }
      results.push(await fq.runItem(item, {
        keepTab: has('--keep-tab'), models, reuse: has('--reuse'), allModels: has('--all-models')
      }));
    }
    const file = fq.saveResults(results);
    const counts = results.reduce((a, r) => { a[r.status] = (a[r.status] || 0) + 1; return a; }, {});
    out({ ok: results.every((r) => !['open_failed', 'needs_login'].includes(r.status)), results, counts, file });
    return results.some((r) => r.status === 'needs_login') ? 5 : 0;
  }

  if (cmd === 'platforms') {
    const sub = args[1] || 'list';
    if (sub === 'clis') {
      const cliInstaller = require('../tools/install-platform-clis');
      if (args[2] === 'install') {
        const r = cliInstaller.runInstaller({ dryRun: has('--dry-run'), only: val('--only'), scripts: has('--scripts') });
        out(r);
        return r.summary.failed ? 6 : 0;
      }
      out(cliInstaller.list());
      return 0;
    }
    const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'platform-capabilities.json'), 'utf8'));
    const cliManifest = (() => {
      try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'platform-clis.json'), 'utf8')); }
      catch (_) { return { platforms: [] }; }
    })();
    const cliMap = new Map((cliManifest.platforms || []).map((x) => [x.id, x.cli]));
    const cliAlias = { baidu: 'qianfan' };
    const st = (p, f) => (p[f] && p[f].status) || 'unknown';
    if (sub === 'list') {
      const group = val('--group');
      let ps = doc.platforms;
      if (group) ps = ps.filter((p) => p.group === group);
      out({
        total: ps.length,
        items: ps.map((p) => ({
          id: p.id, label: p.label, group: p.group, priority: p.priority || null,
          key: st(p, 'key'), free: st(p, 'free'), plans: st(p, 'plans'), invite: st(p, 'invite'),
          pricing: p.pricing && p.pricing.url ? 'link' : 'gap'
        }))
      });
      return 0;
    }
    if (sub === 'show') {
      const id = val('--id');
      let p = doc.platforms.find((x) => x.id === id);
      if (!p && id === 'qianfan') p = doc.platforms.find((x) => x.id === 'baidu');
      if (!p) { out({ ok: false, error: 'platform not found: ' + id }); return 4; }
      const liveCli = cliMap.get(cliAlias[p.id] || p.id);
      if (liveCli) p = Object.assign({}, p, { cli: liveCli });
      out(p);
      return 0;
    }
    if (sub === 'gaps') {
      const res = {};
      res.key = { missing: doc.platforms.filter((p) => st(p, 'key') !== 'known').map((p) => p.id) };
      for (const f of ['free', 'plans', 'invite']) {
        res[f] = { missing: doc.platforms.filter((p) => st(p, f) === 'unknown').map((p) => p.id) };
      }
      res.pricing = { missing: doc.platforms.filter((p) => !(p.pricing && p.pricing.url)).map((p) => p.id) };
      out({ total: doc.platforms.length, gaps: res });
      return 0;
    }
    if (sub === 'probe') {
      const want = String(val('--platforms', '')).split(',').map((x) => x.trim()).filter(Boolean);
      const snap = await supervisor.snapshot();
      const plats = snap.platforms || {};
      for (const [platform, info] of Object.entries(plats)) {
        if (want.length && !want.includes(platform)) continue;
        if (info && info.authenticated !== undefined && info.authenticated !== null) {
          try { platformstate.recordProbeResult(platform, 'default', { authenticated: !!info.authenticated }, { source: 'mcp.listPlatforms' }); } catch (_) {}
        }
      }
      const all = platformstate.summary();
      const accounts = all.accounts || {};
      const acct = accounts.default || Object.values(accounts)[0] || {};
      const filtered = want.length
        ? Object.fromEntries(Object.entries(acct).filter(([k]) => want.includes(k)))
        : acct;
      out({
        ok: true,
        bridge: snap.services && snap.services.bridge && snap.services.bridge.connected,
        mcp: snap.services && snap.services.mcp && snap.services.mcp.connected,
        platforms: filtered,
        state_file: platformstate.statePath(),
        updated_at: all.updated_at,
      });
      return 0;
    }
    console.log('用法：platforms list [--group official|relay] | platforms show --id <id> | platforms gaps | platforms probe [--platforms a,b] | platforms clis [install]');
    return 2;
  }

  if (cmd === 'tokenexchage') {
    const sub = args[1], what = args[2];
    /* ── 三条路（2026-12-20）：直接使用=plan auto/quota claim；从 tokenexchage 择优使用=use；在 tokenexchage 售出(买入)=sell/buy ── */
    if (sub === 'use') {
      // 从 tokenexchage 择优使用（租用/买入）：公开 listings → 择优（有成交优先 → 价低优先）→ --yes 才订阅（需登录）。
      const model = val('--model'), platform = val('--platform'), offeringArg = val('--offering');
      if (!model && !platform && !offeringArg) { console.log('用法：tokenexchage use --model <name> [--platform p] [--max-price N] [--offering id] [--yes]'); return 2; }
      const ls = await tx.listings();
      if (!ls.ok) { out({ ok: false, error: '拉取市场列表失败', status: ls.status }); return 6; }
      const cands = offeringArg
        ? ls.rows.filter((r) => r.offering_id === offeringArg && tx.usableListing(r, Date.now()))
        : tx.pickBestListing(ls.rows, { model, platform, maxPrice: val('--max-price') });
      const view = (r) => ({ offering_id: r.offering_id, platform: r.platform, model: r.model || null,
        price_per_1m: r.price_per_1m, subs: Number(r.subs) || 0, trusted: (Number(r.subs) || 0) > 0,
        listing_quota_type: r.listing_quota_type || null });
      const top = cands.slice(0, 3).map(view);
      if (!cands.length) { out({ ok: false, error: '没有匹配的在售挂牌（可用 tokenexchage market listings 看全部）', model: model || null, platform: platform || null, total: ls.rows.length }); return 4; }
      if (!has('--yes')) { out({ ok: true, dry_run: true, pick: top[0], alternates: top.slice(1), note: '加 --yes 订阅（租用/买入，需 tokenexchage 已登录）' }); return 0; }
      const cap = await tx.captureKey();
      if (!cap.ok) { out({ ok: false, error: cap.error }); if (!has('--keep-tab')) await tx.closeTab(cap.tabId); return 5; }
      const r = await tx.subscribe(cap.key, top[0].offering_id);
      if (!has('--keep-tab')) await tx.closeTab(cap.tabId);
      out({ ok: r.ok, subscribed: r.data, offering: top[0], error: r.ok ? null : r.msg });
      return r.ok ? 0 : 6;
    }
    if (sub === 'sell') {
      // 在 tokenexchage 售出（上架）：挑一把自己已接入的平台 key → 定价上架。默认 dry-run，--yes 才真上架。
      const platform = val('--platform'), price = val('--price');
      if (!platform || !price) { console.log('用法：tokenexchage sell --platform <平台> --price <积分/百万 tokens> [--model <m>] [--key-id <id>] [--yes]'); return 2; }
      const cap = await tx.captureKey();
      if (!cap.ok) { out({ ok: false, error: cap.error }); if (!has('--keep-tab')) await tx.closeTab(cap.tabId); return 5; }
      const r = await tx.sell(cap.key, { platform, price, model: val('--model'), key_id: val('--key-id'), yes: has('--yes') });
      if (!has('--keep-tab')) await tx.closeTab(cap.tabId);
      out(r);
      return r.ok ? 0 : 4;
    }
    if (sub === 'withdraw') {
      const id = args[2] && !String(args[2]).startsWith('--') ? args[2] : val('--offering');
      if (!id) { console.log('用法：tokenexchage withdraw <offering_id> [--yes]'); return 2; }
      if (!has('--yes')) { out({ ok: true, dry_run: true, offering_id: id, note: '加 --yes 撤回挂单（需登录）' }); return 0; }
      const cap = await tx.captureKey();
      if (!cap.ok) { out({ ok: false, error: cap.error }); if (!has('--keep-tab')) await tx.closeTab(cap.tabId); return 5; }
      const r = await tx.withdrawOffering(cap.key, id);
      if (!has('--keep-tab')) await tx.closeTab(cap.tabId);
      out(r);
      return r.ok ? 0 : 6;
    }
    if (sub === 'unsub') {
      const sid = args[2] && !String(args[2]).startsWith('--') ? args[2] : val('--sub');
      if (!sid) { console.log('用法：tokenexchage unsub <sub_id> [--yes]'); return 2; }
      if (!has('--yes')) { out({ ok: true, dry_run: true, sub_id: sid, note: '加 --yes 退租（需登录）' }); return 0; }
      const cap = await tx.captureKey();
      if (!cap.ok) { out({ ok: false, error: cap.error }); if (!has('--keep-tab')) await tx.closeTab(cap.tabId); return 5; }
      const r = await tx.unsubscribe(cap.key, sid);
      if (!has('--keep-tab')) await tx.closeTab(cap.tabId);
      out(r);
      return r.ok ? 0 : 6;
    }
    if (sub !== 'market' || !['listings', 'subs', 'offerings', 'health'].includes(what)) {
      console.log('用法：tokenexchage use --model <name> [--platform p] [--max-price N] [--offering id] [--yes]   从 tokenexchage 择优使用（租用/买入；默认 dry-run）');
      console.log('      tokenexchage sell --platform <平台> --price <积分/百万 tokens> [--model m] [--key-id id] [--yes]   在 tokenexchage 售出（上架自己的 key；默认 dry-run）');
      console.log('      tokenexchage withdraw <offering_id> [--yes] ｜ tokenexchage unsub <sub_id> [--yes]   下架 / 退租');
      console.log('      tokenexchage market listings|subs|offerings|health [--keep-tab]');
      console.log('  listings   公开在售列表（无需登录）');
      console.log('  health     市场只读健康检查（无需登录）');
      console.log('  subs       我的租用（需要 tokenexchage 已登录）');
      console.log('  offerings  我的出租（需要 tokenexchage 已登录）');
      return 2;
    }
    let key = '', tabId = null;
    if (what !== 'listings' && what !== 'health') {
      const cap = await tx.captureKey();
      if (!cap.ok) {
        out({ ok: false, error: cap.error });
        if (!has('--keep-tab')) await tx.closeTab(cap.tabId);
        return 5;
      }
      key = cap.key; tabId = cap.tabId;
    }
    const paths = {
      listings: '/api/gateway/usage/listings',
      health: '/api/gateway/usage/health',
      subs: '/api/gateway/usage/my-subs',
      offerings: '/api/gateway/usage/my-offerings'
    };
    const r = await tx.getJson(paths[what], key);
    if (!has('--keep-tab')) await tx.closeTab(tabId);
    if (!r.json) { out({ ok: false, status: r.status, error: r.text }); return 6; }
    out({
      ok: r.status === 200 && (r.json.code === 200 || r.json.code === undefined),
      status: r.status,
      code: r.json.code,
      data: tx.sanitize(r.json.data !== undefined ? r.json.data : r.json)
    });
    return (r.json.code === 200 || r.json.code === undefined) ? 0 : 6;
  }

  if (cmd === 'freemodel') {
    const sub = args[1] || 'copy';
    if (!['key', 'copy', 'status'].includes(sub)) {
      console.log('用法：freemodel key|copy|status [--keep-tab]');
      console.log('  key     读取 alli 控制台的 freemodel key（只显示掩码）');
      console.log('  copy    读取并复制 BASE_URL + API_KEY 到剪贴板（key 不打印）');
      console.log('  status  校验 key 并返回模型数量');
      return 2;
    }
    const cap = await fm.captureKey();
    if (!cap.ok) {
      out({ ok: false, error: cap.error });
      if (!has('--keep-tab')) await fm.closeTab(cap.tabId);
      return 5;
    }
    const v = await fm.validateKey(cap.key);
    if (sub === 'copy') {
      const copied = fm.copyText(`BASE_URL=${cap.base_url}\nAPI_KEY=${cap.key}`);
      out({
        ok: v.ok, copied, base_url: cap.base_url, api_key_masked: cap.masked,
        models: v.models, status: v.status, note: copied ? '已复制到剪贴板' : '剪贴板不可用'
      });
    } else {
      out({
        ok: v.ok, base_url: cap.base_url, api_key_masked: cap.masked,
        models: v.models, status: v.status
      });
    }
    if (!has('--keep-tab')) await fm.closeTab(cap.tabId);
    return v.ok ? 0 : 6;
  }

  if (cmd === 'flows') {
    const flows = loadFlows(cfg.flowsDir());
    let bad = 0;
    for (const f of flows) {
      const ok = f.errors.length === 0;
      if (!ok) bad++;
      console.log(`${ok ? 'OK ' : 'ERR'} ${path.basename(f.file)}` +
        (f.flow ? `  ${f.flow.id}@v${f.flow.version} (${f.flow.status})` : ''));
      for (const e of f.errors) console.log(`    - ${e}`);
    }
    return bad ? 1 : 0;
  }

  if (cmd === 'say') {
    const text = args.slice(1).filter((a) => !String(a).startsWith('--')).join(' ').trim();
    const plan = intentlib.route(text);
    const resolved = plan.target === 'client'
      ? { bin: process.execPath, argv: [__filename, ...plan.args] }
      : plan.target === 'srvprice' ? { bin: process.env.SRVPRICE_CLI_BIN || 'srvprice', argv: plan.args }
        : null;
    const payload = Object.assign({}, plan, {
      command: resolved ? [resolved.bin, ...resolved.argv].join(' ') : null
    });
    if (!has('--run') || !resolved) {
      out(payload);
      return resolved ? 0 : 2;
    }
    const r = spawnSync(resolved.bin, resolved.argv, { stdio: 'inherit', windowsHide: true });
    return r.status == null ? 1 : r.status;
  }

  if (cmd === 'record') {
    const sub = args[1];
    if (sub === 'start') {
      const id = String(val('--id', '') || '');
      const r = await daemonPost('/record/start', { id }, 8000);
      out(r || { ok: false, error: '连不上本地桥' });
      return r && r.ok ? 0 : 6;
    }
    if (sub === 'stop') {
      const r = await daemonPost('/record/stop', {}, 8000);
      const count = (r && r.count) || 0;
      if (r && r.ok && count === 0) {
        process.stderr.write('警告：本次记录 0 条事件（扩展可能未注入，或页面操作未被监听）\n');
      }
      out({ ok: !!(r && r.ok), id: (r && r.id) || null, count });
      return r && r.ok ? 0 : 6;
    }
    if (sub === 'status') {
      const r = await daemonGet('/record/status');
      out(r || { ok: false, error: '连不上本地桥' });
      return 0;
    }
    console.log('用法：record start [--id vendor.task] | record stop | record status');
    return 2;
  }

  if (cmd === 'flow' && args[1] === 'doctor') {
    const all = has('--all');
    const platform = String(val('--platform', args[2] || ''));
    if (!platform && !all) {
      console.log('用法：flow doctor --platform <平台> [--draft-url URL] [--live] [--promote]  |  flow doctor --all [--live] [--platforms a,b]');
      return 2;
    }
    try {
      if (all) {
        const plats = String(val('--platforms', '')).split(',').map((x) => x.trim()).filter(Boolean);
        const r = await flowdoctor.doctorAll({
          platforms: plats,
          live: has('--live'),
          promote: has('--promote'),
          publishWaitMs: Math.max(10, Number(val('--wait-timeout', '60'))) * 1000,
        });
        out(r);
        return r.ok ? 0 : 6;
      }
      const r = await flowdoctor.doctor({
        platform,
        draftUrl: val('--draft-url', ''),
        live: has('--live'),
        promote: has('--promote'),
        keepTabs: has('--keep-tabs'),
        publishWaitMs: Math.max(10, Number(val('--wait-timeout', '60'))) * 1000,
      });
      out(r);
      return r.ok ? 0 : (r.error === 'login_required' ? 7 : 6);
    } catch (e) {
      out({ ok: false, error: e.message });
      return 2;
    }
  }

  if (cmd === 'flow' && args[1] === 'promote') {
    const platform = String(val('--platform', args[2] || ''));
    if (!platform) { console.log('用法：flow promote <platform>'); return 2; }
    try {
      const r = flowdoctor.promote(platform);
      out(r);
      return r.ok ? 0 : 6;
    } catch (e) {
      out({ ok: false, error: e.message });
      return 2;
    }
  }

  if (cmd === 'video') {
    const sub = args[1] || '';
    const resolveAccountsArg = (v) => {
      if (!v) return v;
      const mx = videoaccounts.matrix();
      const bySlot = new Map(mx.slots.map((s) => [String(s.slot), s.account]));
      const list = Array.isArray(v) ? v : String(v).split(',').map((s) => s.trim()).filter(Boolean);
      return list.map((x) => {
        if (/^\d+$/.test(String(x))) {
          if (!bySlot.has(String(x))) throw new Error('没有这个账号序号：' + x);
          return bySlot.get(String(x));
        }
        if (x !== 'default' && !videoaccounts.has(x)) throw new Error('账号没有可用的 cookie 快照：' + x);
        return x;
      }).join(',');
    };
    try {
      if (sub === 'support') {
        // 视频线模型支持包（随包 data/model-support.json 的 video profile）：脚本/配音/视频等角色默认与可用性。
        const ms = require('../lib/model_support');
        if (has('--json')) { out(ms.payload('video')); return 0; }
        console.log(ms.text('video'));
        return 0;
      }
      if (sub === 'add') {
        const dryRun = has('--dry-run');
        const wantPick = has('--pick');
        let jobs;
        if (val('--spec')) {
          const sp = path.resolve(String(val('--spec')));
          let data = JSON.parse(fs.readFileSync(sp, 'utf8'));
          if (wantPick) {
            if (Array.isArray(data) || Array.isArray(data.jobs)) throw new Error('--pick 只能配合单个 spec 对象使用');
            const pk = await accountpicker.pickTargets({ platforms: data.platforms || val('--platforms'), title: '选择发布账号（可多选）' });
            if (!pk.ok) { out({ ok: false, cancelled: !!pk.cancelled, error: pk.error || '已取消' }); return 2; }
            data = Object.assign({}, data, { targets: pk.targets });
            delete data.accounts; delete data.platforms;
          }
          jobs = videopublish.expandSpec(data, {
            specDir: path.dirname(sp),
            platforms: wantPick ? null : val('--platforms'),
            accounts: resolveAccountsArg(val('--accounts') || val('--slots')),
            publishAt: val('--publish-at'),
            tags: val('--tags'),
            staggerMinutes: val('--stagger-minutes'),
          });
        } else if (val('--dir')) {
          const dir = path.resolve(String(val('--dir')));
          const sb = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'storyboard.json'), 'utf8')); } catch (_) { return {}; } })();
          const video = path.join(dir, 'out', 'video.mp4');
          if (!fs.existsSync(video)) { out({ ok: false, error: '目录里没有 out/video.mp4：' + dir }); return 2; }
          const cover = path.join(dir, 'cover.png');
          const platforms = val('--platforms') || 'douyin';
          const explicitAccounts = val('--accounts') || val('--slots');
          const autoPick = wantPick || (!explicitAccounts && process.stdout.isTTY && process.env.SRVPRICE_NO_PICK !== '1');
          if (!wantPick && !explicitAccounts && !autoPick) {
            out({ ok: false, error: '非交互环境发布必须加 --pick（弹出多选框选账号）或显式 --accounts/--slots' });
            return 2;
          }
          let spec = {
            video,
            title: val('--title') || sb.title || path.basename(dir),
            content: val('--content') || '',
            tags: val('--tags') || [],
            cover: fs.existsSync(cover) ? cover : '',
            partition: val('--partition') || sb.partition || '',
            publish_at: val('--publish-at') || 'now',
          };
          if (autoPick) {
            const pk = await accountpicker.pickTargets({ platforms: String(platforms).split(',').map((s) => s.trim()).filter(Boolean), title: '选择发布账号（可多选）' });
            if (!pk.ok) { out({ ok: false, cancelled: !!pk.cancelled, error: pk.error || '已取消' }); return 2; }
            spec.targets = pk.targets;
          } else {
            spec.platforms = platforms;
            spec.accounts = resolveAccountsArg(explicitAccounts || 'default');
          }
          jobs = videopublish.expandSpec(spec, { specDir: dir });
        } else {
          out({ ok: false, error: '用法：video add --spec jobs.json | --dir <taskdir> [--platforms ...] [--accounts ...|--slots ...|--pick] [--publish-at ...] [--dry-run]' });
          return 2;
        }
        const r = videopublish.addJobs(jobs, { dryRun });
        out({ ok: true, dry_run: dryRun, added: r.added.length, skipped: r.skipped.length,
          jobs: r.added.map((x) => ({ id: x.id, account: x.account, platform: x.platform, publish_at: x.publish_at, title: x.title })),
          skipped: r.skipped });
        return 0;
      }
      if (sub === 'list') {
        const q = videopublish.listQueue({ status: val('--status') });
        out({ ok: true, jobs: q, file: videopublish.queueFile() });
        return 0;
      }
      if (sub === 'tick') {
        const r = await videopublish.tick({ live: has('--live'), limit: Number(val('--limit', '0')) || 0 });
        out(r);
        return r.ok ? 0 : 6;
      }
      if (sub === 'retry') {
        if (!args[2]) { out({ ok: false, error: '用法：video retry <id>' }); return 2; }
        const it = videopublish.retryJob(args[2]);
        out({ ok: true, id: it.id, status: it.status });
        return 0;
      }
      if (sub === 'cancel') {
        if (!args[2]) { out({ ok: false, error: '用法：video cancel <id>' }); return 2; }
        const it = videopublish.cancelJob(args[2]);
        out({ ok: true, id: it.id, status: it.status });
        return 0;
      }
      if (sub === 'accounts') {
        const act = args[2] || 'list';
        if (act === 'list') { out({ ok: true, accounts: videoaccounts.list(), matrix: videoaccounts.matrix(), dir: videoaccounts.dir() }); return 0; }
        if (act === 'matrix') { out(Object.assign({ ok: true, dir: videoaccounts.dir() }, videoaccounts.matrix())); return 0; }
        if (act === 'order') {
          if (args.length <= 3) { out({ ok: true, order: videoaccounts.getOrder(), matrix: videoaccounts.matrix() }); return 0; }
          const order = videoaccounts.setOrder(args.slice(3).join(','));
          out({ ok: true, order, matrix: videoaccounts.matrix() });
          return 0;
        }
        if (act === 'save') {
          if (!args[3]) { out({ ok: false, error: '用法：video accounts save <name> [--platform p | --platforms a,b]' }); return 2; }
          const r = await videoaccounts.save(args[3], { platform: val('--platform') || undefined, platforms: val('--platforms') || undefined });
          out(r);
          return r.ok ? 0 : 6;
        }
        if (act === 'login') {
          const plats = String(val('--platforms') || Object.keys(videoaccounts.PLATFORMS).join(',')).split(',').map((s) => s.trim()).filter(Boolean);
          const cleared = await videoaccounts.clearPlatforms(plats);
          const opened = await videoaccounts.openLoginPages(plats);
          out({ ok: true, platforms: plats, cleared, opened: opened.urls,
            next: args[3] ? '登录完成后运行：srvprice-client video accounts save ' + args[3] + ' --platforms ' + plats.join(',') : '登录完成后运行：srvprice-client video accounts save <账号名> --platforms ' + plats.join(',') });
          return 0;
        }
        if (act === 'use') {
          let name = args[3];
          if (!name || name === '--pick' || String(name).startsWith('--')) {
            const pk = await accountpicker.pickAccount();
            if (!pk.ok) { out({ ok: false, cancelled: !!pk.cancelled, error: pk.error || '已取消' }); return 2; }
            name = pk.account;
          } else if (/^\d+$/.test(String(name))) {
            const slot = videoaccounts.matrix().slots.find((s) => String(s.slot) === String(name));
            if (!slot) { out({ ok: false, error: '没有这个账号序号：' + name }); return 2; }
            name = slot.account;
          }
          const r = await videoaccounts.use(name, { platform: val('--platform') || undefined });
          out(r);
          return r.ok ? 0 : 6;
        }
        if (act === 'pick') {
          const pk = await accountpicker.pickAccount();
          out(Object.assign({}, pk));
          return pk.ok ? 0 : 2;
        }
        out({ ok: false, error: '用法：video accounts list|matrix|order a,b,c|save <name> [--platform p]|use [<name|序号>] [--platform p]' });
        return 2;
      }
      if (sub === 'engage') {
        const act = args[2] || '';
        const parseComments = () => {
          const commentVal = val('--comment');
          const commentsVal = val('--comments');
          if (commentsVal != null) return String(commentsVal).includes('||') ? String(commentsVal).split('||').map((s) => s.trim()).filter(Boolean) : String(commentsVal);
          return commentVal != null ? String(commentVal) : undefined;
        };
        const writeOut = (file, obj) => {
          const f = path.resolve(String(file));
          fs.mkdirSync(path.dirname(f), { recursive: true });
          fs.writeFileSync(f, JSON.stringify(obj, null, 2) + '\n');
          return f;
        };
        const briefJob = (x) => ({ id: x.id, platform: x.platform, url: x.url, account: x.account, action: x.action, text: x.text || undefined, reply_target: x.reply_target || undefined, approval: x.approval, source: x.source, publish_at: x.publish_at });
        if (act === 'add') {
          const dryRun = has('--dry-run');
          const replyOpts = {
            replyLatest: has('--reply-latest') ? true : undefined,
            replyKeyword: val('--reply-keyword'),
            replyCommentId: val('--reply-comment-id'),
            approval: val('--approval') || undefined,
          };
          const hasReply = !!(replyOpts.replyLatest || replyOpts.replyKeyword != null || replyOpts.replyCommentId != null);
          const fromCand = val('--from-candidates');
          let jobs;
          let cands = null;
          if (fromCand != null) {
            const candFile = path.resolve(String(fromCand));
            const raw = JSON.parse(fs.readFileSync(candFile, 'utf8'));
            cands = Array.isArray(raw) ? raw : (Array.isArray(raw.candidates) ? raw.candidates : []);
            const wantIds = new Set(engagediscover.parseIds(val('--candidate-ids') || ''));
            const accounts = resolveAccountsArg(val('--accounts') || val('--slots') || 'default');
            const cs = parseComments();
            const texts = cs == null ? null : (Array.isArray(cs) ? cs : [cs]);
            const approval = replyOpts.approval || 'draft';
            jobs = [];
            for (const c of cands) {
              if (c.status && c.status !== 'pending') continue;
              if (wantIds.size && !wantIds.has(c.id)) continue;
              const sp = videoengage.expandSpec({
                platform: c.platform, url: c.url, accounts, like: false,
                comment: texts || c.suggested, reply_comment_id: c.action === 'reply' ? c.target_comment_id : undefined,
                publish_at: val('--publish-at') || 'now', stagger_seconds: val('--stagger-seconds'),
              }, { approval, source: 'discover' });
              jobs = jobs.concat(sp);
            }
          } else if (val('--spec')) {
            const sp = path.resolve(String(val('--spec')));
            const data = JSON.parse(fs.readFileSync(sp, 'utf8'));
            jobs = videoengage.expandSpec(data, Object.assign({
              platform: val('--platform'), url: val('--url'), accounts: resolveAccountsArg(val('--accounts') || val('--slots')),
              publishAt: val('--publish-at'), staggerSeconds: val('--stagger-seconds'), source: val('--source') || 'manual',
            }, replyOpts));
          } else {
            const platform = val('--platform');
            const url = val('--url');
            const commentSpec = parseComments();
            jobs = videoengage.expandSpec(Object.assign({
              platform, url,
              accounts: resolveAccountsArg(val('--accounts') || val('--slots') || 'default'),
              like: has('--like') ? true : ((commentSpec !== undefined || hasReply) ? false : true),
              comment: has('--no-comment') ? false : commentSpec,
              publish_at: val('--publish-at') || 'now',
              stagger_seconds: val('--stagger-seconds'),
              source: 'manual',
            }, replyOpts));
          }
          const r = videoengage.addJobs(jobs, { dryRun });
          out({ ok: true, dry_run: dryRun, added: r.added.length, skipped: r.skipped.length,
            jobs: r.added.map(briefJob), skipped: r.skipped });
          return 0;
        }
        if (act === 'list') {
          out({ ok: true, jobs: videoengage.listQueue({ status: val('--status') }), file: videoengage.queueFile() });
          return 0;
        }
        if (act === 'comments') {
          const platform = val('--platform');
          const url = val('--url');
          const limit = Number(val('--limit', '0')) || 0;
          const r = await videoengage.scrapeComments({ platform, url, limit, account: val('--account') || '' });
          let outFile = null;
          if (r.ok && val('--out')) outFile = writeOut(val('--out'), { platform, url, count: r.items.length, items: r.items, at: new Date().toISOString() });
          out({ ok: r.ok, platform, url, count: r.items.length, items: r.items, flow: r.flow, out: outFile || undefined, error: r.error || (r.result && r.result.detail && r.result.detail.error) || undefined });
          return r.ok ? 0 : 6;
        }
        if (act === 'discover') {
          const platform = val('--platform');
          const query = val('--query') || '';
          const hashtag = val('--hashtag') || '';
          const limit = Number(val('--limit', '0')) || 0;
          const dryRun = has('--dry-run');
          const searchUrl = engagediscover.buildSearchUrl(platform, { query, hashtag });
          const r = await videoengage.discoverVideos({ platform, searchUrl, query, hashtag, limit, account: val('--account') || '' });
          let candAdd = { added: [], skipped: [] };
          let outFile = null;
          if (r.ok) {
            candAdd = engagediscover.addCandidates(platform, r.items, { query, hashtag, dryRun, suggestCount: 3 });
            if (!dryRun && val('--out')) outFile = writeOut(val('--out'), { platform, query, hashtag, search_url: searchUrl, count: r.items.length, items: r.items, at: new Date().toISOString() });
          }
          out({ ok: r.ok, dry_run: dryRun, platform, search_url: searchUrl, count: r.items.length, items: r.items,
            candidates_added: candAdd.added.length, candidates_skipped: candAdd.skipped.length,
            candidates_file: dryRun ? undefined : engagediscover.candidatesFile(), out: outFile || undefined,
            error: r.error || (r.result && r.result.detail && r.result.detail.error) || undefined });
          return r.ok ? 0 : 6;
        }
        if (act === 'candidates') {
          const op = args[3] || '';
          if (op === 'list') {
            out({ ok: true, candidates: engagediscover.listCandidates({ status: val('--status') }), file: engagediscover.candidatesFile() });
            return 0;
          }
          // 位置参数里的候选 id：跳过 --flag 与带值 flag 的取值（否则 --accounts main 等会被当成 id）。
          const ids = parsePositionalIds(4);
          if (op === 'approve') {
            const dryRun = has('--dry-run');
            const cs = parseComments();
            const texts = cs == null ? null : (Array.isArray(cs) ? cs : [cs]);
            const r = engagediscover.approveCandidates(ids, {
              accounts: resolveAccountsArg(val('--accounts') || val('--slots') || 'default'),
              texts, approval: val('--approval') || 'approved', dryRun,
            });
            const okAll = r.results.length > 0 && r.results.every((x) => x.ok);
            out({ ok: okAll, dry_run: dryRun, results: r.results, file: r.file });
            return okAll ? 0 : 4;
          }
          if (op === 'reject') {
            const dryRun = has('--dry-run');
            const r = engagediscover.rejectCandidates(ids, { dryRun });
            const okAll = r.rejected.length > 0 && (r.missing || []).length === 0;
            out({ ok: okAll, dry_run: dryRun, rejected: r.rejected, missing: r.missing || [] });
            return okAll ? 0 : 4;
          }
          out({ ok: false, error: '用法：video engage candidates list|approve <ids>|reject <ids>' });
          return 2;
        }
        if (act === 'policy') {
          out(Object.assign({ ok: true, file: engagepolicy.policyFile() }, engagepolicy.summary(videoengage.loadQueue())));
          return 0;
        }
        if (act === 'tick') {
          const r = await videoengage.tick({ live: has('--live'), limit: Number(val('--limit', '0')) || 0 });
          out(r);
          return r.ok ? 0 : 6;
        }
        if (act === 'retry' || act === 'cancel') {
          if (!args[3]) { out({ ok: false, error: '用法：video engage ' + act + ' <id>' }); return 2; }
          const it = act === 'retry' ? videoengage.retryJob(args[3]) : videoengage.cancelJob(args[3]);
          out({ ok: true, id: it.id, status: it.status });
          return 0;
        }
        out({ ok: false, error: '用法：video engage add|list|tick|retry|cancel|comments|discover|candidates|policy ...' });
        return 2;
      }
      out({ ok: false, error: '用法：video add|list|tick|retry|cancel|accounts|engage ...' });
      return 2;
    } catch (e) {
      out({ ok: false, error: String((e && e.message) || e) });
      return 2;
    }
  }

  if (cmd === 'workflow') {
    const sub = args[1] || '';
    const wcfg = workflowconfig.load();
    const accountId = String(val('--account-id', '') || wcfg.account_id || 'default');
    const pubBase = ((userconfig.load() || {}).publisher || {}).base_url || 'https://pub.xgeo.asia';
    const parseOut = (txt) => {
      const t = String(txt || '').trim();
      try { return JSON.parse(t); } catch (_) {}
      const i = t.indexOf('{');
      const j = t.lastIndexOf('}');
      if (i >= 0 && j > i) { try { return JSON.parse(t.slice(i, j + 1)); } catch (_) {} }
      return null;
    };
    const flowFor = (platform) => {
      const uDir = flowdoctor.userFlowsDir();
      const pDir = flowdoctor.packageFlowsDir();
      const f = fs.existsSync(path.join(uDir, platform + '.publish.json'))
        ? flowdoctor.readFlow(uDir, platform) : flowdoctor.readFlow(pDir, platform);
      return f;
    };
    const verifyUrl = (url, title) => new Promise((resolve) => {
      try {
        const u = new URL(url);
        const mod = u.protocol === 'https:' ? require('https') : http;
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
    const deps = {
      getAuth: async (platform) => {
        const rec = platformstate.get(platform, accountId, { maxAgeMs: Number(val('--auth-ttl', '300')) * 1000 });
        if (!rec) return { logged_in: null, reason: 'not_probed', detail: '登录态未探测：先运行 srvprice-client platforms probe' };
        return { logged_in: rec.logged_in, reason: rec.reason, detail: rec.reason === 'login_wall' ? '未登录：请在专用 Chrome 登录 ' + platform : null };
      },
      getFlow: async (platform) => flowFor(platform),
      submit: async (req) => {
        const file = req.file || val('--file', '');
        if (!file) return { ok: false, error: '缺 --file' };
        const argv = [__filename, 'publish', '--file', file, '--account-id', req.account_id || accountId,
          '--wait', '--wait-timeout', String(val('--wait-timeout', '240')), '--json'];
        if (req.platforms && req.platforms.length) argv.push('--platforms', req.platforms.join(','));
        if (req.draft_only) argv.push('--draft-only');
        if (req.tags && req.tags.length) argv.push('--tags', req.tags.join(','));
        if (req.category) argv.push('--category', req.category);
        if (req.cover_url) argv.push('--cover', req.cover_url);
        const r = spawnSync(process.execPath, argv, { encoding: 'utf8', timeout: 600000, env: process.env, windowsHide: true });
        const j = parseOut((r.stdout || '') + '\n' + (r.stderr || ''));
        if (!j) return { ok: false, error: 'publish 输出无法解析：' + String(r.stderr || r.stdout || '').slice(0, 200) };
        // publish JSON 的 summary 丢了 last_error/result_raw；用 publisher 原始 job 补全账本字段。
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

    if (sub === 'config') {
      if (process.argv.includes('--set')) {
        const patch = workflowconfig.parseSetArgs(process.argv);
        const next = workflowconfig.save(patch);
        out({ ok: true, file: workflowconfig.file(), config: next });
        return 0;
      }
      out({ ok: true, file: workflowconfig.file(), config: wcfg });
      return 0;
    }
    const runOptsFromArgs = (dateStr) => {
      const useCfg = has('--today') || has('--date') || dateStr;
      const file = String(val('--file', '') || (useCfg ? workflowconfig.resolveArticleFile(wcfg, dateStr || val('--date', '') || workflowconfig.todayStr()) : ''));
      let platforms = String(val('--platforms', '')).split(',').map((x) => x.trim()).filter(Boolean);
      if (!platforms.length && useCfg && wcfg.platforms.length) platforms = wcfg.platforms.slice();
      if (!platforms.length) {
        const m = formats.matrix().platforms || {};
        for (const [id, v] of Object.entries(m)) if (v && v.mcp_route) platforms.push(id);
      }
      const tags = String(val('--tags', '')).split(',').map((x) => x.trim()).filter(Boolean);
      return {
        file,
        platforms,
        title: val('--title', ''),
        account_id: accountId,
        publish: has('--draft') ? false : (has('--publish') ? true : (useCfg ? wcfg.publish !== false : false)),
        cover_url: val('--cover', '') || (useCfg ? wcfg.cover_url : ''),
        tags: tags.length ? tags : (useCfg ? wcfg.tags.slice() : []),
        category: val('--category', '') || (useCfg ? wcfg.category : ''),
        dryRun: has('--dry-run'),
      };
    };
    if (sub === 'run' || sub === 'daily') {
      try {
        const opts = runOptsFromArgs(sub === 'daily' ? (val('--date', '') || workflowconfig.todayStr()) : null);
        opts.today = has('--today');
        const dateStr = val('--date', '') || workflowconfig.todayStr();
        // cron 每日运行时平台登录态缓存可能已过期：先用现成 supervisor.snapshot() 刷一遍 platform-state（只读探测）。
        if (sub === 'daily' || has('--today') || has('--date')) {
          try { await supervisor.snapshot(); } catch (_) {}
        }
        const r = await publishflow.run(opts, deps);
        if (sub === 'daily') {
          const reportFile = path.join(cfg.appDir(), 'workflow-report.json');
          fs.writeFileSync(reportFile, JSON.stringify(Object.assign({ date: dateStr }, r), null, 2) + '\n');
          try {
            fs.appendFileSync(path.join(cfg.appDir(), 'daily-runs.jsonl'), JSON.stringify({
              at: new Date().toISOString(), date: dateStr, run_id: r.run_id, status: r.status,
              counts: r.summary && r.summary.counts,
            }) + '\n');
          } catch (_) {}
          let notify = null;
          if (wcfg.notify_cmd) {
            const nr = spawnSync(wcfg.notify_cmd, {
              shell: true, encoding: 'utf8', timeout: 60000,
              env: Object.assign({}, process.env, {
                SRVPRICE_WORKFLOW_RESULT: JSON.stringify(r),
                SRVPRICE_WORKFLOW_STATUS: r.status,
                SRVPRICE_WORKFLOW_DATE: dateStr,
              }),
            });
            notify = { ok: nr.status === 0, status: nr.status, error: nr.status === 0 ? undefined : String(nr.stderr || '').slice(0, 200) };
          }
          r.report_file = reportFile;
          r.notify = notify;
        }
        out(r);
        return r.status === 'done' ? 0 : (r.status === 'needs_human' ? 7 : (r.status === 'waiting' ? 0 : 6));
      } catch (e) {
        out({ ok: false, error: e.message });
        return 2;
      }
    }
    if (sub === 'resume') {
      const id = args[2] || val('--run', '') || publishledger.latestRunId();
      if (!id) { out({ ok: false, error: '没有可 resume 的 run' }); return 2; }
      try {
        const r = await publishflow.resume(id, { publish: has('--publish') ? true : undefined, force: has('--force') }, deps);
        out(r);
        return r.status === 'done' ? 0 : (r.status === 'needs_human' ? 7 : (r.status === 'waiting' ? 0 : 6));
      } catch (e) {
        out({ ok: false, error: e.message });
        return 2;
      }
    }
    if (sub === 'tick') {
      try {
        const r = await publishflow.tick({ pollOnly: has('--poll-only'), limit: Number(val('--limit', '50')) || 50 }, deps);
        out(r);
        return 0;
      } catch (e) {
        out({ ok: false, error: e.message });
        return 2;
      }
    }
    if (sub === 'status') {
      const id = args[2] || val('--run', '') || publishledger.latestRunId();
      if (!id) { out({ ok: false, error: '还没有 workflow run' }); return 4; }
      const st = publishledger.loadState(id);
      if (!st) { out({ ok: false, error: 'run 不存在：' + id }); return 4; }
      const sum = publishledger.summarize(st);
      if (has('--summary')) { out(Object.assign({ ok: true }, sum)); return 0; }
      out({ ok: true, run_id: st.run_id, status: st.status, article_id: st.article_id || null, updated_at: st.updated_at, inputs: Object.assign({}, st.inputs, { body_md: undefined }),
        summary: sum, steps: publishledger.readSteps(id).slice(-30) });
      return 0;
    }
    console.log('用法：workflow run --file <md> --platforms a,b [--publish] [--dry-run] [--account-id X] [--tags a,b] [--cover URL] [--category C]');
    console.log('      workflow run --today [--date YYYY-MM-DD]  |  workflow daily [--date YYYY-MM-DD]  |  workflow config [--set k=v|JSON]...');
    console.log('      workflow status [run_id] [--summary] | workflow resume <run_id> [--publish] [--force] | workflow tick [--poll-only]');
    return 2;
  }

  if (cmd === 'flow' && args[1] === 'sync') {
    const r = setuplib.syncFlows({ force: has('--force') });
    out(r);
    return r.ok ? 0 : 5;
  }

  if (cmd === 'flow' && args[1] === 'save') {
    const id = args[2];
    if (!id) {
      console.log('用法：flow save <vendor.task> [--vendor x] [--title T]');
      return 2;
    }
    const st = await daemonGet('/record/status');
    const events = (st && Array.isArray(st.events)) ? st.events : [];
    if (!events.length) {
      console.log('没有可保存的记录：先 record start → 在页面操作 → record stop');
      return 4;
    }
    const vendor = String(val('--vendor', String(id).split('.')[0] || ''));
    const flow = eventsToFlow(events, {
      id, vendor,
      title: String(val('--title', id)),
      success: has('--success')
    });
    const errs = validateFlow(flow);
    if (errs.length) {
      out({ ok: false, id, errors: errs, flow });
      return 1;
    }
    const file = path.join(cfg.flowsDir(), `${id}.json`);
    fs.writeFileSync(file, JSON.stringify(flow, null, 2) + '\n');
    out({
      ok: true, file, steps: flow.steps.length, status: flow.status,
      events: events.length, success: !!has('--success'),
      variables: Object.keys(flow.variables || {})
    });
    return 0;
  }

  if (cmd === 'flow' && args[1] === 'health') {
    const id = args[2];
    const h = flowhealth.load();
    out(id ? { id, health: h.flows[id] || null } : h);
    return 0;
  }

  if (cmd === 'flow' && args[1] === 'reset-health') {
    const id = args[2];
    if (!id) { console.log('用法：flow reset-health <id>'); return 2; }
    flowhealth.reset(id);
    out({ ok: true, id, reset: true });
    return 0;
  }

  if (cmd === 'flow' && args[1] === 'publish') {
    const id = args[2];
    if (!id) { console.log('用法：flow publish <id> --account <账号标签>'); return 2; }
    const account = String(val('--account', ''));
    if (!account) { console.log('需要 --account（账号标签，只存 hash）'); return 2; }
    const hit = loadFlows(cfg.flowsDir()).find((f) => f.flow && f.flow.id === id);
    if (!hit) { console.log(`没有找到流程：${id}`); return 4; }
    if (hit.errors.length) { out({ ok: false, id, errors: hit.errors }); return 1; }
    try {
      const r = await flowlib.publish(hit.flow, account);
      out(r);
      return 0;
    } catch (e) {
      console.log('共享库写入失败：' + String((e && e.message) || e));
      return 6;
    }
  }

  if (cmd === 'flow' && args[1] === 'lib') {
    const id = args[2];
    let s;
    try { s = await flowlib.summary(id); } catch (e) {
      console.log('共享库读取失败：' + String((e && e.message) || e));
      return 6;
    }
    if (id && !s) { console.log(`共享库里没有：${id}`); return 4; }
    out(s);
    return 0;
  }

  if (cmd === 'flow' && args[1] === 'pull') {
    const id = args[2];
    if (!id) { console.log('用法：flow pull <id> --yes'); return 2; }
    let merged;
    try { merged = await flowlib.pull(id); } catch (e) {
      console.log('共享库读取失败：' + String((e && e.message) || e));
      return 6;
    }
    if (!merged) { console.log(`共享库里没有：${id}`); return 4; }
    if (!has('--yes')) {
      out({ ok: false, id, status: merged.status, steps: merged.steps.length, error: '写回本地流程需要 --yes' });
      return 7;
    }
    const errs = validateFlow(merged);
    if (errs.length) { out({ ok: false, id, errors: errs }); return 1; }
    const file = path.join(cfg.flowsDir(), `${id}.json`);
    let backup = null;
    if (fs.existsSync(file)) {
      backup = `${file}.bak-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15)}`;
      fs.copyFileSync(file, backup);
    }
    fs.writeFileSync(file, JSON.stringify(merged, null, 2) + '\n');
    out({ ok: true, id, status: merged.status, steps: merged.steps.length, file, backup });
    return 0;
  }

  if (cmd === 'flow' && args[1] === 'promote') {
    const id = args[2];
    if (!id) {
      console.log('用法：flow promote <id> [--var k=v] --yes');
      return 2;
    }
    const flows = loadFlows(cfg.flowsDir());
    const hit = flows.find((f) => f.flow && f.flow.id === id);
    if (!hit) { console.log(`没有找到流程：${id}`); return 4; }
    if (hit.errors.length) { out({ ok: false, id, errors: hit.errors }); return 1; }
    const f = hit.flow;
    if (f.status === 'active') { out({ ok: true, id, status: 'active', note: '已经是 active' }); return 0; }
    if (!f.meta || !f.meta.recorded_success) {
      out({ ok: false, id, error: '没有成功信号：先 flow save --success 重新固化' });
      return 1;
    }
    const pv = parseVars();
    if (pv.error) { console.log(pv.error); return 2; }
    const rf = resolveFlowVars(f, pv.provided);
    if (rf.missing.length) {
      out({ ok: false, id, error: '缺少变量：promote 前先用 --var 做一次校验', missing: rf.missing });
      return 2;
    }
    const plan = planFlow(rf.flow);
    if (plan.unresolved_placeholders.length) {
      out({ ok: false, id, error: '仍有未替换变量', unresolved: plan.unresolved_placeholders });
      return 2;
    }
    if (!has('--yes')) {
      out({ ok: false, id, error: '提升为 active 需要 --yes', plan });
      return 7;
    }
    f.status = 'active';
    f.notes = String(f.notes || '') +
      ` 2026-11-21 promote：记录成功 + 计划校验通过（变量 ${JSON.stringify(rf.vars)}）。`;
    fs.writeFileSync(hit.file, JSON.stringify(f, null, 2) + '\n');
    out({ ok: true, id, status: 'active', file: hit.file, steps: (f.steps || []).length, variables: rf.vars });
    return 0;
  }

  if (cmd === 'flow') {
    const sub = args[1];
    if (sub !== 'run' || !args[2]) {
      console.log('用法：flow run <id> [--dry-run] [--var k=v ...] [--vars k=v,k2=v2]');
      console.log('      --execute 真正执行；人机门会停下等页面操作，检测到完成自动继续（右下角「我已完成」兜底）');
      console.log('      --keep-tabs 流程结束后不关闭本次打开的标签页（默认成功即关闭）；--close-tabs 强制关闭');
      console.log('      --allow-commands 执行 run_command 步骤（默认拒绝）；--allow-destructive 放行破坏性动词');
      console.log('      破坏性流程（destructive:true）必须用 --confirm <实例ID> 二次确认');
      console.log('      flow save <vendor.task> [--vendor x] [--title T]   # 把本机记录固化成草稿');
      return 2;
    }
    const wanted = args[2];
    const flows = loadFlows(cfg.flowsDir());
    const hit = flows.find((f) => f.flow && f.flow.id === wanted);
    if (!hit) {
      console.log(`没有找到流程：${wanted}`);
      return 4;
    }
    if (hit.errors.length) {
      out({ id: wanted, errors: hit.errors });
      return 1;
    }
    // 流程变量：--var k=v（可重复）/ --vars k=v,k2=v2
    const pv = parseVars();
    if (pv.error) { console.log(pv.error); return 2; }
    // 邀请链接：flow 声明了 invite_url 且调用方没给 → 从运行时配置注入（不进代码/包）
    const injected = referrals.injectInviteVars(hit.flow, pv.provided);
    if (injected) Object.assign(pv.provided, injected);
    const rf = resolveFlowVars(hit.flow, pv.provided);
    const decl = hit.flow.variables || {};
    if (rf.missing.length) {
      const missingNote = rf.missing.includes('invite_url')
        ? `未配置邀请链接：请在 ${referrals.configPath()} 写入 vendors.${hit.flow.vendor}.invite_url（或 --var invite_url=...）`
        : '先用 --var k=v（可重复）或 --vars k=v,k2=v2 补齐参数';
      if (!has('--execute') || has('--dry-run')) {
        out({
          mode: 'dry-run',
          flow: wanted,
          missing: rf.missing,
          variables: decl,
          note: missingNote
        });
        return 0;
      }
      console.log(`缺参数：${rf.missing.join(', ')}。${missingNote}`);
      return 2;
    }
    if (rf.unresolved.length) {
      if (!has('--execute') || has('--dry-run')) {
        out({ mode: 'dry-run', flow: wanted, unresolved: rf.unresolved, note: '仍有未替换变量' });
        return 0;
      }
      console.log(`变量未替换：${rf.unresolved.join(', ')}`);
      return 2;
    }
    const plan = planFlow(rf.flow);
    // 骨架阶段一律 dry-run：真正执行要等扩展连上 + vault 物化（第二期）
    if (!has('--execute')) {
      out({ mode: 'dry-run', plan, variables: rf.vars, note: '骨架阶段不执行；加 --execute 需要扩展已连接且凭据已物化' });
      return 0;
    }
    const total = (rf.flow.steps || []).length;
    // 记录这次流程开出来的标签页（扩展 open 的 detail 是 new_tab:<id>），收尾时关掉
    const openedTabs = [];
    const execTracked = async (step) => {
      const r = await daemonExec(step);
      const m = /(?:new_tab|tab):(\d+)/.exec(String((r && r.detail) || ''));
      if (m) openedTabs.push(Number(m[1]));
      return r;
    };
    const res = await runFlow(rf.flow, {
      bridge: { connected: () => true, exec: execTracked },
      runCommand: has('--allow-commands')
        ? (cmd, o) => commandlib.run(cmd, o)
        : undefined,
      allowDestructive: has('--allow-destructive'),
      confirmValue: String(val('--confirm', '') || ''),
      // 人机门：卡片用 prompt 现注入（CSDN/npm 这类没有 content script 的页面也能显示），
      // 满足 auto 条件自动继续；按钮始终兜底。
      waitHuman: (step, ctx) => waitHumanGate(hit.flow.title, step, ctx),
      onEvent: (e) => {
        state.appendEvent({ flow: hit.flow.id, ...e });
        const stepLabel = `第 ${(e.index || 0) + 1}/${total} 步 · ${e.step_id || ''}`;
        if (e.type === 'exec') {
          daemonOverlay({ title: hit.flow.title, step: stepLabel, message: e.retry ? '登录完成，重试本步' : '正在执行', status: 'running', id: e.step_id });
        }
      }
    });
    // 收尾：成功后关掉本次流程开的页面；停在人机门时保留当前那个（还要人在上面操作）
    const keepTabs = (has('--keep-tabs') || rf.flow.keep_tabs === true) && !has('--close-tabs');
    if (!keepTabs && openedTabs.length) {
      const ids = res.ok ? openedTabs : openedTabs.slice(0, -1);
      if (ids.length) {
        const c = await daemonCloseTabs(ids);
        res.closed_tabs = (c && c.closed) || ids;
        state.appendEvent({ flow: wanted, type: 'tabs_closed', ids: res.closed_tabs, ok: !!res.ok });
      }
    }
    // P3：健康度记账 + 连续失败自动降级（human_gate 不算失败）
    let entry = null;
    if (res.ok) {
      entry = flowhealth.success(wanted, rf.flow.version);
    } else if (res.reason === 'step_failed') {
      // 只对“页面/步骤真的失败”计数；bridge 未连、凭据缺失等环境问题不降级流程
      entry = flowhealth.failure(wanted, rf.flow.version, res);
    }
    if (entry && flowhealth.shouldDowngrade(entry)) {
      const hit2 = loadFlows(cfg.flowsDir())
        .find((x) => x.flow && x.flow.id === wanted && x.flow.version === rf.flow.version);
      if (hit2 && hit2.flow.status === 'active') {
        hit2.flow.status = 'draft';
        hit2.flow.notes = String(hit2.flow.notes || '') +
          ` 自动降级：v${rf.flow.version} 连续 ${entry.failures} 次失败（${res.reason} @ ${res.stoppedAt || '-'}）。`;
        fs.writeFileSync(hit2.file, JSON.stringify(hit2.flow, null, 2) + '\n');
        res.downgraded = { from: 'active', to: 'draft', failures: entry.failures };
        state.appendEvent({ flow: wanted, type: 'flow_downgraded', failures: entry.failures, reason: res.reason });
      }
    }
    out(res);
    return res.ok ? 0 : 6;
  }

  if (cmd === 'step') {
    const sub = args[1];
    if (sub !== 'run' || !args[2] || !args[3]) {
      console.log('用法：step run <flow-id> <step-id>');
      return 2;
    }
    const flows = loadFlows(cfg.flowsDir());
    const hit = flows.find((f) => f.flow && f.flow.id === args[2]);
    if (!hit) { console.log(`没有找到流程：${args[2]}`); return 4; }
    if (hit.errors.length) { out({ id: args[2], errors: hit.errors }); return 1; }
    const step = (hit.flow.steps || []).find((s) => s.step_id === args[3]);
    if (!step) { console.log(`没有找到步骤：${args[3]}`); return 4; }
    const total = (hit.flow.steps || []).length;
    const index = (hit.flow.steps || []).findIndex((s) => s.step_id === step.step_id);
    const label = `第 ${index + 1}/${total} 步 · ${step.step_id}`;

    if (step.human || step.sensitive) {
      // 有 auto 条件的普通门：直接等（页面满足条件自动继续）；敏感步仍只认按钮
      if (step.auto && !step.sensitive) {
        const w = await waitHumanGate(hit.flow.title, step, { reason: 'human_gate' });
        out({
          step_id: step.step_id,
          waiting: !w.ok,
          via: w.via || null,
          reason: w.reason || null,
          note: w.ok ? '已检测到完成，继续下一步' : '还没检测到完成；可继续点页面右下角「我已完成」'
        });
        return w.ok ? 0 : 7;
      }
      // 人机门：在页面浮层里提示，用户点「我已完成」后桥会记下 ack（用 `ack` 查看）
      const ov = await daemonOverlay({
        title: hit.flow.title,
        step: label,
        message: '需要你完成：' + step.step_id,
        status: 'waiting',
        ack: '我已完成',
        id: step.step_id
      });
      out({ waiting: true, step_id: step.step_id, overlay: ov, note: '人机门：请在页面浮层点「我已完成」，然后用 ack 命令查看' });
      return has('--force') ? 0 : 7;
    }

    await daemonOverlay({
      title: hit.flow.title,
      step: label,
      message: '正在执行：' + (step.do && step.do.action),
      status: 'running',
      id: step.step_id
    });
    const before = await daemonState();
    let result = await daemonExec(step);
    // 登录墙：不是失败，是等人。登录完成后刷新页面状态并重试本步一次。
    if (!result.ok && step.login_wall && /登录|登入|sign\s*in|log\s*in/i.test(String(result.error || ''))) {
      const w = await waitHumanGate(hit.flow.title, step, { reason: 'login_wall', error: result.error });
      if (w.ok) {
        await daemonOverlay({ title: hit.flow.title, step: label, message: '登录完成，重试本步', status: 'running', id: step.step_id });
        result = await daemonExec(step);
      }
    }
    // 导航类步骤：等 SPA 把页面渲染出来再往下走（否则下一步会在空页上点）
    if (result.ok && (step.do && (step.do.action === 'open' || step.do.action === 'navigate'))) {
      // 用注入探针判断页面是否渲染出来（不依赖 content script 的状态回传）
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 700));
        const p = await daemonPost('/probe', {}, 10000);
        const fr = (p && p.detail && p.detail.frames) || [];
        const top = fr.find((f) => f.frame_id === 0) || fr[0];
        if (top && String(top.text_sample || '').length > 80) break;
      }
      await new Promise((r) => setTimeout(r, 800));
    } else {
      await new Promise((r) => setTimeout(r, 600));
    }
    const after = await daemonState();
    await daemonOverlay({
      title: hit.flow.title,
      step: label,
      message: result.ok ? ('完成：' + (result.detail || '')) : ('失败：' + (result.error || '')),
      status: result.ok ? 'done' : 'fail',
      id: step.step_id
    });
    out({
      flow: hit.flow.id,
      step_id: step.step_id,
      action: step.do && step.do.action,
      result,
      before: before && before.state,
      after: after && after.state
    });
    state.appendEvent({ flow: hit.flow.id, step_id: step.step_id, ok: !!result.ok });
    return result.ok ? 0 : 6;
  }

  if (cmd === 'stt-set') {
    const patch = {};
    if (val('--cli')) patch.cli = String(val('--cli'));
    if (val('--model')) patch.model = String(val('--model'));
    if (!Object.keys(patch).length) {
      console.log('用法：stt-set --cli <whisper-cli/main.exe> --model <ggml-*.bin>');
      return 2;
    }
    out(stt.setConfig(patch));
    return 0;
  }

  if (cmd === 'listen') {
    if (has('--check')) {
      out(Object.assign(stt.status(), { recorder: recorder.status() }));
      return 0;
    }
    if (has('--devices')) {
      const r = await recorder.printDevices();
      out(r);
      return r.ok ? 0 : 6;
    }
    if (has('--mic')) {
      const maxSec = Number(val('--max', '30'));
      const silence = Number(val('--silence', '2000'));
      if (process.stderr.isTTY) {
        process.stderr.write('\u001b[2K🎤 请开始说话…（静默 ' + Math.round(silence / 1000) + ' 秒自动结束，Ctrl+C 停止）\n');
      }
      const dev = val('--device');
      const r = await recorder.listen({
        lang: val('--lang', 'zh'),
        debug: has('--debug'),
        backend: val('--backend'),
        model: val('--model'),
        device: dev === undefined ? undefined : Number(dev),
        maxMs: (Number.isFinite(maxSec) && maxSec > 0 ? maxSec : 30) * 1000,
        silenceMs: Number.isFinite(silence) && silence >= 0 ? silence : 2000,
        finalWav: has('--final-wav'),
        keepWavDir: has('--keep-wav'),
        onPartial: process.stderr.isTTY && !has('--text')
          ? (t) => process.stderr.write('\r\u001b[2K… 识别中：' + t.slice(-60))
          : null
      });
      if (has('--text')) {
        if (r.ok) process.stdout.write(r.text + '\n');
        else console.error(r.error || r.reason || '没有识别出内容');
      } else {
        out(r);
      }
      return r.ok ? 0 : 3;
    }
    const file = val('--file');
    if (!file) {
      console.log('用法：listen --mic [--lang zh] [--max 30] [--silence 4000] [--text]');
      console.log('      listen --devices ｜ listen --file <wav> [--lang zh] ｜ listen --check');
      return 2;
    }
    const r = await stt.transcribe(file, { lang: val('--lang', 'zh') });
    out(r);
    return r.ok ? 0 : 6;
  }

  if (cmd === 'features') {
    // MCP 接入后的 7 个主要功能（用户视角菜单）
    const mf = require('../lib/main_features');
    if (has('--json')) out({ features: mf.FEATURES });
    else console.log(mf.text());
    return 0;
  }

  if (cmd === 'plan') {
    // 指定模型找节省方案 / 选 Token Plan（与 MCP 的 srvprice_find_plan / srvprice_token_plans 同源）
    const planslib = require('../lib/plans');
    const sub = args[1];
    if (!sub) {
      console.log('用法：plan find --model <name> ｜ plan token [--platform X] [--model Y] ｜ plan snapshot [--json]');
      return 2;
    }
    if (sub === 'snapshot') {
      const snap = require('../data/savings-snapshot.json');
      if (has('--json')) { out(snap); return 0; }
      let packs = 0, sav = 0, tp = 0;
      for (const v of Object.values(snap.vendors || {})) {
        packs += (v.resource_packs || []).length;
        sav += (v.savings_plans || []).length;
        tp += (v.token_plans || []).length;
      }
      console.log(`价格快照 as_of ${snap.as_of}｜${Object.keys(snap.vendors || {}).length} 个平台｜资源包 ${packs} 档｜节省计划 ${sav} 档｜Token Plan ${tp} 档`);
      return 0;
    }
    if (sub === 'find') {
      const model = val('--model') || args[2];
      if (!model) { console.log('用法：plan find --model <name> [--json]'); return 2; }
      const r = await planslib.findForModel(model);
      if (has('--json')) out(r); else console.log(r.text || r.error);
      return r.ok ? 0 : 4;
    }
    if (sub === 'token') {
      const r = await planslib.tokenPlans({ platform: val('--platform'), model: val('--model') });
      if (has('--json')) out(r); else console.log(r.text);
      return 0;
    }
    if (sub === 'best') {
      // 最优组合 / 最优选择：给定模型 + 月用量 → 免费额度先抵、候选按覆盖成本升序、给最优选择与组合。
      const model = val('--model') || (args[2] && !String(args[2]).startsWith('--') ? args[2] : '');
      const tokensRaw = val('--tokens');
      if (!model || !tokensRaw) { console.log('用法：plan best --model <name> --tokens <每月tokens，如 30000000> [--months N] [--json]'); return 2; }
      const r = await planslib.bestCombination({ model, tokens: tokensRaw, months: val('--months') });
      if (has('--json')) out(r); else console.log(r.text || r.error);
      return r.ok ? 0 : 4;
    }
    if (sub === 'auto') {
      // 个人号自动化：最优组合 + 可自动步骤（免费额度自动领取/接入）。默认 dry-run；--yes 才动浏览器。
      //   登录/验证码/付款是人工门；srvprice 不代付、不代下单。
      const model = val('--model') || (args[2] && !String(args[2]).startsWith('--') ? args[2] : '');
      const tokensRaw = val('--tokens');
      if (!model || !tokensRaw) { console.log('用法：plan auto --model <name> --tokens <每月tokens> [--months N] [--yes] [--json]'); return 2; }
      const r = await planslib.bestCombination({ model, tokens: tokensRaw, months: val('--months') });
      if (!r.ok) { console.log(r.text || r.error); return 4; }
      const yes = has('--yes') || has('--run');
      const steps = [];
      if (!yes) {
        if (has('--json')) out(Object.assign({}, r, { auto: { executed: false, hint: '加 --yes 执行可自动步骤（免费额度自动领取 + 接入）；登录/验证码/付款仍需本人' } }));
        else {
          console.log(r.text);
          console.log('');
          console.log('【个人号自动化】三选一（在 agent 里可选）：');
          console.log(`  ① 直接使用（免费额度 / 自有 key）: 本命令加 --yes（自动 quota claim → free connect）；或 model key add --id <vendor>`);
          console.log(`  ② 从 tokenexchage 择优使用:        srvprice-client tokenexchage use --model ${model} [--yes]`);
          console.log('  ③ 在 tokenexchage 售出（买入）:    srvprice-client tokenexchage sell --platform <平台> --price <积分/百万> [--yes] ｜ 买入=②订阅');
          console.log('  dry-run：加 --yes 执行可自动步骤（免费额度自动领取 → 抓 key 入 vault → 上架 tokenexchage）；');
          console.log('  需先 `srvprice-client start` 起桥 + 专用 Chrome；登录/验证码/付款是你本人的门，不会替你点。');
        }
        return 0;
      }
      // --yes：只自动「免费额度领取 + 接入」这一段；资源包/Token Plan 仍需人工付款。
      let fq; let fc;
      try { fq = require('../lib/freequota'); fc = require('../lib/freeconnect'); } catch (e) {
        out({ ok: false, error: '加载 freequota/freeconnect 失败: ' + e.message, steps: [] }); return 6;
      }
      const catalog = fq.loadCatalog();
      let canon = null;
      try { canon = await fc.fetchCanonical(); } catch (_) { canon = null; }
      const autoVendors = r.auto_free_vendors || [];
      if (!autoVendors.length) {
        if (has('--json')) out(Object.assign({}, r, { auto: { executed: true, steps: [], note: '该模型组合里没有可自动领取的免费额度条目' } }));
        else console.log('该模型组合里没有可自动领取的免费额度条目（无 free_summary 可用额度）；其余步骤见上方「自动化下一步」。');
        return 0;
      }
      for (const v of autoVendors) {
        const item = catalog.items.find((x) => x.vendor === v);
        const page = fc.pageFor(v);
        const step = { vendor: v };
        if (item) {
          try { step.claim = await fq.runItem(item, { keepTab: false }); } catch (e) { step.claim = { status: 'error', error: String(e.message || e) }; }
        } else step.claim = { status: 'no_catalog_item' };
        const cs = step.claim && step.claim.status;
        if (page && canon && cs !== 'needs_login' && cs !== 'open_failed') {
          try { step.connect = await fc.connectOne(page, fc.offeringFor(canon, v), {}); } catch (e) { step.connect = { ok: false, error: String(e.message || e) }; }
        }
        steps.push(step);
      }
      if (has('--json')) out(Object.assign({}, r, { auto: { executed: true, steps } }));
      else {
        console.log(r.text);
        console.log('');
        console.log('【个人号自动化】已执行可自动步骤：');
        for (const s of steps) {
          const c = s.claim ? (s.claim.status || (s.claim.ok ? 'ok' : 'fail')) : '—';
          const k = s.connect ? (s.connect.ok ? ('key→vault→上架 ok' + (s.connect.offering && s.connect.offering.listing_quota_type === 'free' ? ' [免费额度]' : '')) : ('接入失败: ' + (s.connect.error || ''))) : '未接入';
          console.log(`- ${s.vendor}: 领取=${c}；${k}`);
        }
        console.log('仍待你本人：登录/验证码/付款（资源包/Token Plan 入口见上）；剩余步骤看「自动化下一步」。');
      }
      return 0;
    }
    console.log('用法：plan find --model <name> ｜ plan best --model <name> --tokens <月用量> ｜ plan auto --model <name> --tokens <月用量> [--yes] ｜ plan token [--platform X] [--model Y] ｜ plan snapshot [--json]');
    return 2;
  }

  if (cmd === 'referral') {
    // 推荐配置（台账 §五）：服务端签名 → 客户端验签/版本不降级/失败回退官方入口。
    // 只在用户显式执行 `referral open <id> --yes` 时打开浏览器；其余流程一律不静默访问。
    const sub = args[1] || 'list';
    if (sub === 'list') {
      const r = await referralConfig.load({ offline: has('--offline'), url: val('--url') });
      if (!r.ok) { out({ ok: false, source: r.source, error: r.error || 'no valid config' }); return 6; }
      out({
        ok: true, source: r.source, version: r.config.version,
        generated_at: r.config.generated_at || null, valid_until: r.config.valid_until || null,
        entries: referralConfig.listEntries(r.config)
      });
      return 0;
    }
    if (sub === 'open') {
      const id = args[2];
      if (!id) { console.log('用法：referral open <id> [--yes] [--offline]'); return 2; }
      const r = await referralConfig.load({ offline: has('--offline'), url: val('--url') });
      if (!r.ok) { out({ ok: false, error: r.error || 'no valid config' }); return 6; }
      const e = referralConfig.openEntry(r.config, id);
      if (!e.ok) { out(e); return 4; }
      console.log('推荐入口：' + (e.url || ('邀请码 ' + e.invite_code)));
      if (has('--yes') && e.url) {
        // explorer 直接接 URL 参数，避免 cmd /c start 把 URL 里的 & 当命令分隔符。
        const opener = process.platform === 'win32'
          ? ['explorer', [e.url]]
          : process.platform === 'darwin' ? ['open', [e.url]] : ['xdg-open', [e.url]];
        spawn(opener[0], opener[1], { detached: true, stdio: 'ignore' }).unref();
        console.log('已在浏览器打开（用户主动操作）。');
      } else {
        console.log('未自动打开；确认后自行点击，或加 --yes 由本命令打开。');
      }
      return 0;
    }
    console.log('用法：referral list [--offline] [--url U] ｜ referral open <id> [--yes]');
    return 2;
  }

  if (cmd === 'voice') {
    if (has('--check')) {
      out(await voiceCheck());
      return 0;
    }
    const text = args.slice(1).filter((a) => a !== '--check').join(' ').trim();
    if (!text) {
      console.log('用法：voice "<text>" ｜ voice --check');
      return 2;
    }
    const r = speak(text, 'done');
    console.log(JSON.stringify(r));
    return r.spoken ? 0 : 1;
  }

  console.log(`未知命令：${cmd}`);
  return 2;
}

main().then((code) => process.exit(code)).catch((e) => {
  console.error(e && e.stack || e);
  process.exit(1);
});
