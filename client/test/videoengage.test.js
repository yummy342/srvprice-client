'use strict';

// 互动（回复/评论/发现/限速审批）与候选状态机的回归测试。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'srvprice-ve-test-'));
process.env.SRVPRICE_CLIENT_HOME = HOME;

const ve = require('../lib/videoengage');
const policy = require('../lib/engagepolicy');
const discover = require('../lib/engagediscover');
const util = require('../lib/engageutil');

const URL1 = 'https://www.douyin.com/video/7683888221113093416';
const NOW = Date.parse('2026-12-20T04:00:00Z');

function resetHome() {
  for (const f of fs.readdirSync(HOME)) fs.rmSync(path.join(HOME, f), { recursive: true, force: true });
}

test('expandSpec：reply 字符串/对象/关键词/评论 id 都能生成 reply 任务', () => {
  const one = ve.expandSpec({ platform: 'douyin', url: URL1, accounts: ['main'], comments: 'hi', reply: 'latest' });
  assert.strictEqual(one.length, 1);
  assert.strictEqual(one[0].action, 'reply');
  assert.deepStrictEqual(one[0].reply_target, { type: 'latest' });
  const two = ve.expandSpec({ platform: 'douyin', url: URL1, accounts: ['main'], comments: 'hi', reply: { type: 'latest' } });
  assert.strictEqual(two[0].action, 'reply');
  const kw = ve.expandSpec({ platform: 'douyin', url: URL1, accounts: ['main'], comment: 'hi' }, { replyKeyword: '多少钱' });
  assert.strictEqual(kw[0].action, 'reply');
  assert.deepStrictEqual(kw[0].reply_target, { type: 'keyword', keyword: '多少钱' });
  const byId = ve.expandSpec({ platform: 'douyin', url: URL1, accounts: ['main'], comment: 'hi', reply_comment_id: 'c123' });
  assert.deepStrictEqual(byId[0].reply_target, { type: 'comment_id', comment_id: 'c123' });
});

test('expandSpec：默认 like、approval/source 透传、manual 平台拒绝、reply 缺文案报错', () => {
  const like = ve.expandSpec({ platform: 'douyin', url: URL1, accounts: ['main'] }, { approval: 'draft', source: 'discover' });
  assert.strictEqual(like[0].action, 'like');
  assert.strictEqual(like[0].approval, 'draft');
  assert.strictEqual(like[0].source, 'discover');
  assert.throws(() => ve.expandSpec({ platform: 'weixin-channels', url: URL1, accounts: ['main'] }), /manual/);
  assert.throws(() => ve.expandSpec({ platform: 'douyin', url: URL1, accounts: ['main'], reply: 'latest' }), /必须提供评论文案/);
});

test('keyFor：同输入同 key；回复目标不同 key 不同', () => {
  const a = ve.keyFor('douyin', URL1, 'main', 'comment', 'hi', null);
  const b = ve.keyFor('douyin', URL1, 'main', 'comment', 'hi', null);
  assert.strictEqual(a, b);
  const r1 = ve.keyFor('douyin', URL1, 'main', 'reply', 'hi', { type: 'latest' });
  const r2 = ve.keyFor('douyin', URL1, 'main', 'reply', 'hi', { type: 'comment_id', comment_id: 'x' });
  assert.notStrictEqual(r1, r2);
});

test('engagepolicy：审批门禁 / 禁词 / 日限 / 间隔 / 冷却', () => {
  resetHome();
  const base = { id: 'j1', platform: 'douyin', url: URL1, account: 'main', action: 'comment', text: '写得很清楚', status: 'pending', approval: 'approved', source: 'manual' };
  assert.strictEqual(policy.check(base, [], { now: NOW }).ok, true);
  // discover 的 draft 必须被拦
  const d = policy.check(Object.assign({}, base, { source: 'discover', approval: 'draft' }), [], { now: NOW });
  assert.strictEqual(d.ok, false);
  assert.strictEqual(d.code, 'approval');
  // 禁词
  for (const t of ['看这里 https://x.com', '电话 13800138000', '加我微信聊', '扫码领福利']) {
    assert.strictEqual(policy.checkText(t, policy.loadPolicy()).ok, false, t);
  }
  assert.strictEqual(policy.checkText('', policy.loadPolicy()).code, 'empty_text');
  // 日限：同账号当日 done 达到 10 → 拦住
  const done = [];
  for (let i = 0; i < 10; i++) done.push({ id: 'd' + i, platform: 'douyin', url: 'https://x/' + i, account: 'main', action: 'comment', status: 'done', done_at: new Date(NOW - 60000).toISOString(), approval: 'approved' });
  const dl = policy.check(base, done, { now: NOW });
  assert.strictEqual(dl.ok, false);
  assert.strictEqual(dl.code, 'daily_limit');
  // 间隔：同账号刚做过动作（<90s）→ 拦住；别的账号不受影响
  const just = [{ id: 'p', platform: 'douyin', url: 'https://y/1', account: 'main', action: 'like', status: 'done', attempts: 1, last_attempt_ts: NOW - 5000, approval: 'approved' }];
  assert.strictEqual(policy.check(base, just, { now: NOW }).code, 'interval');
  assert.strictEqual(policy.check(Object.assign({}, base, { account: 'acc2' }), just, { now: NOW }).ok, true);
  // 冷却：只影响该账号
  policy.recordCooldown('main', 'needs_sms', { now: NOW, seconds: 60 });
  assert.strictEqual(policy.check(base, [], { now: NOW }).code, 'cooldown');
  assert.strictEqual(policy.check(Object.assign({}, base, { account: 'acc2', id: 'j2', url: 'https://y/2' }), [], { now: NOW }).ok, true);
  policy.clearCooldown('main');
  assert.strictEqual(policy.check(base, [], { now: NOW }).ok, true);
});

test('engagepolicy.same_url：pending 同伴不再互相锁死；running/done 才计数；query 参数不同视作同视频', () => {
  resetHome();
  const A = { id: 'A', platform: 'douyin', url: URL1, account: 'main', action: 'comment', text: 'a', status: 'pending', approval: 'approved', source: 'manual' };
  const B = { id: 'B', platform: 'douyin', url: URL1 + '?from=share', account: 'main', action: 'comment', text: 'b', status: 'pending', approval: 'approved', source: 'manual' };
  // 两条都 pending：都能过（不会互锁）
  assert.strictEqual(policy.check(A, [A, B], { now: NOW }).ok, true);
  assert.strictEqual(policy.check(B, [A, B], { now: NOW }).ok, true);
  // A running 后，B 被同视频限次拦下
  const A2 = Object.assign({}, A, { status: 'running' });
  const r = policy.check(B, [A2, B], { now: NOW });
  assert.strictEqual(r.code, 'same_url');
  // A done 也一样
  const A3 = Object.assign({}, A, { status: 'done' });
  assert.strictEqual(policy.check(B, [A3, B], { now: NOW }).code, 'same_url');
  // 不同账号不受影响
  assert.strictEqual(policy.check(Object.assign({}, B, { account: 'acc2' }), [A3, B], { now: NOW }).ok, true);
});

test('engagepolicy.loadPolicy 返回深拷贝，不污染默认值', () => {
  resetHome();
  const p = policy.loadPolicy();
  p.daily_limits.comment = 999;
  p.forbidden_patterns.push({ code: 'x', re: 'x' });
  assert.strictEqual(policy.DEFAULT_POLICY.daily_limits.comment, 10);
  assert.ok(policy.DEFAULT_POLICY.forbidden_patterns.length <= 4);
});

test('engagediscover：候选去重按归一化 URL；suggestCount；非法 url 跳过', () => {
  resetHome();
  const r = discover.addCandidates('douyin', [
    { url: URL1 + '?a=1', title: 't1', author: 'u1' },
    { url: URL1 + '?a=2', title: 't2', author: 'u1' },
    { url: 'ftp://bad', title: 'bad' },
  ], { query: 'q', suggestCount: 2 });
  assert.strictEqual(r.added.length, 1);
  assert.strictEqual(r.added[0].suggested.length, 2);
  assert.ok(r.skipped.some((x) => x.reason === 'duplicate'));
  assert.ok(r.skipped.some((x) => x.reason === 'invalid_url'));
  assert.strictEqual(discover.candidateId('douyin', URL1 + '?x=1'), discover.candidateId('douyin', URL1));
  assert.strictEqual(discover.listCandidates().length, 1);
});

test('engagediscover：approve dry-run 不改状态；approve 真正入队；reply 缺 target 拒绝；reject dry-run 不改', () => {
  resetHome();
  const r = discover.addCandidates('douyin', [{ url: URL1, title: 't', author: 'u' }], { suggestCount: 1 });
  const id = r.added[0].id;
  const dry = discover.approveCandidates(id, { accounts: ['main'], texts: ['文案'], dryRun: true });
  assert.strictEqual(dry.results[0].ok, true);
  assert.strictEqual(dry.results[0].added.length, 1);
  assert.strictEqual(discover.listCandidates()[0].status, 'pending');
  assert.strictEqual(ve.loadQueue().length, 0);
  const real = discover.approveCandidates(id, { accounts: ['main'], texts: ['文案'] });
  assert.strictEqual(real.results[0].ok, true);
  assert.strictEqual(discover.listCandidates()[0].status, 'approved');
  const q = ve.loadQueue();
  assert.strictEqual(q.length, 1);
  assert.strictEqual(q[0].source, 'discover');
  assert.strictEqual(q[0].approval, 'approved');
  assert.strictEqual(q[0].action, 'comment');
  // 重复 approve 同一 id：状态非 pending → 失败
  assert.strictEqual(discover.approveCandidates(id, { accounts: ['main'] }).results[0].ok, false);
  // reply 候选缺 target_comment_id → 拒绝而不是静默变 comment
  const list = discover.loadCandidates();
  list.push({ id: 'cd-badreply', platform: 'douyin', url: URL1 + '?x=9', title: 't', author: '', action: 'reply', suggested: ['a'], status: 'pending' });
  discover.saveCandidates(list);
  const br = discover.approveCandidates('cd-badreply', { accounts: ['main'], texts: ['a'] });
  assert.strictEqual(br.results[0].ok, false);
  assert.strictEqual(br.results[0].reason, 'missing_target_comment_id');
  // reject dry-run 不改状态（用仍 pending 的 cd-badreply）
  const rd = discover.rejectCandidates('cd-badreply', { dryRun: true });
  assert.deepStrictEqual(rd.rejected, ['cd-badreply']);
  assert.strictEqual(discover.listCandidates().find((c) => c.id === 'cd-badreply').status, 'pending');
  const rr = discover.rejectCandidates('cd-badreply');
  assert.deepStrictEqual(rr.rejected, ['cd-badreply']);
  assert.deepStrictEqual(rr.missing, []);
  // 已 approved 的候选不能再 reject（进 missing），不存在的 id 也一样
  assert.deepStrictEqual(discover.rejectCandidates(id).missing, [id]);
  assert.strictEqual(discover.rejectCandidates('cd-nope').missing[0], 'cd-nope');
});

test('util.normUrl：去 query/hash 与尾斜杠', () => {
  assert.strictEqual(util.normUrl('https://www.douyin.com/video/123/?x=1#h'), 'https://www.douyin.com/video/123');
  assert.strictEqual(util.normUrl('https://www.bilibili.com/video/BV1abc/'), 'https://www.bilibili.com/video/BV1abc');
});

test('tick：审批/限速门禁 + 执行流程（stub execFlow，不碰浏览器）', async () => {
  resetHome();
  const past = NOW - 60000;
  const q = [
    { id: 'eg-a', key: 'ka', platform: 'douyin', url: URL1, account: 'main', action: 'comment', text: '第一条', approval: 'approved', source: 'manual', status: 'pending', attempts: 0, publish_ts: past, publish_at: '2026-12-20 11:58' },
    // eg-b 比 eg-a 晚 120 秒（> min_interval 90s）：先过「间隔」门，才能测到「同视频限次」门。
    { id: 'eg-b', key: 'kb', platform: 'douyin', url: URL1, account: 'main', action: 'comment', text: '第二条', approval: 'approved', source: 'manual', status: 'pending', attempts: 0, publish_ts: past + 120000, publish_at: '2026-12-20 12:01' },
    { id: 'eg-c', key: 'kc', platform: 'douyin', url: 'https://www.douyin.com/video/999', account: 'main', action: 'comment', text: '引流文案', approval: 'draft', source: 'discover', status: 'pending', attempts: 0, publish_ts: past, publish_at: '2026-12-20 11:58' },
  ];
  ve.saveQueue(q);
  const executed = [];
  const r = await ve.tick({ live: true, now: NOW, execFlow: async (job) => { executed.push(job.id); return { ok: true }; } });
  assert.strictEqual(r.dry_run, false);
  const byId = Object.fromEntries(r.results.map((x) => [x.id, x]));
  assert.strictEqual(byId['eg-a'].status, 'done');
  assert.strictEqual(executed.includes('eg-a'), true);
  assert.strictEqual(byId['eg-c'].status, 'skipped');
  assert.match(byId['eg-c'].error, /policy:approval/);   // draft 引流被审批门禁拦
  // 第二条同视频 120 秒后才到点（过了 interval 门）→ 被同视频限次拦（A 已 done）
  const r2 = await ve.tick({ live: true, now: NOW + 120000, execFlow: async (job) => { executed.push(job.id); return { ok: true }; } });
  const b2 = r2.results.find((x) => x.id === 'eg-b');
  assert.strictEqual(b2.status, 'skipped');
  assert.match(b2.error, /policy:same_url/);
  assert.deepStrictEqual(executed, ['eg-a']);
  const fresh = ve.loadQueue();
  assert.strictEqual(fresh.find((x) => x.id === 'eg-a').status, 'done');
  assert.strictEqual(fresh.find((x) => x.id === 'eg-b').status, 'pending');
});

test('CLI：candidates approve/reject 的 ids 不吞选项，--dry-run 不改状态', () => {
  resetHome();
  const home = HOME;
  // 账号快照（main 抖音已登录）
  const accFile = path.join(home, 'video-accounts', 'platforms', 'douyin', 'main.json');
  fs.mkdirSync(path.dirname(accFile), { recursive: true });
  fs.writeFileSync(accFile, JSON.stringify({
    name: 'main', platform: 'douyin', saved_at: '2026-12-20T00:00:00Z', domains: ['douyin.com'], logged_in: true,
    cookies: [{ name: 'sessionid', value: 'x', domain: '.douyin.com', expires: 4102444800 }],
  }));
  const candFile = path.join(home, 'engage-candidates.json');
  fs.writeFileSync(candFile, JSON.stringify([
    { id: 'cd-cli0001', platform: 'douyin', url: URL1, title: 't', author: '', action: 'comment', suggested: ['文案'], status: 'pending', created_at: 'x', updated_at: 'x' },
  ]));
  const bin = path.join(__dirname, '..', 'bin', 'srvprice-client.js');
  const run = (argv) => spawnSync(process.execPath, [bin, ...argv], {
    env: Object.assign({}, process.env, { SRVPRICE_CLIENT_HOME: home }), encoding: 'utf8', timeout: 60000,
  });
  // approve --dry-run：只返回该候选 1 条结果，无 not_found 噪音
  const ap = run(['video', 'engage', 'candidates', 'approve', 'cd-cli0001', '--accounts', 'main', '--comments', '好文', '--dry-run']);
  const aj = JSON.parse(ap.stdout);
  assert.strictEqual(ap.status, 0, ap.stderr);
  assert.strictEqual(aj.ok, true);
  assert.strictEqual(aj.results.length, 1);
  assert.strictEqual(aj.results[0].id, 'cd-cli0001');
  assert.strictEqual(aj.results[0].ok, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(candFile, 'utf8'))[0].status, 'pending');
  // 未知 id：ok=false 且非零退出
  const bad = run(['video', 'engage', 'candidates', 'approve', 'cd-nope', '--dry-run']);
  assert.notStrictEqual(bad.status, 0);
  assert.strictEqual(JSON.parse(bad.stdout).ok, false);
  // reject --dry-run：不改状态
  const rj = run(['video', 'engage', 'candidates', 'reject', 'cd-cli0001', '--dry-run']);
  const rjson = JSON.parse(rj.stdout);
  assert.strictEqual(rj.status, 0, rj.stderr);
  assert.strictEqual(rjson.ok, true);
  assert.deepStrictEqual(rjson.rejected, ['cd-cli0001']);
  assert.strictEqual(rjson.dry_run, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(candFile, 'utf8'))[0].status, 'pending');
  // 真正 reject：改状态
  const r2 = run(['video', 'engage', 'candidates', 'reject', 'cd-cli0001']);
  assert.strictEqual(r2.status, 0, r2.stderr);
  assert.strictEqual(JSON.parse(fs.readFileSync(candFile, 'utf8'))[0].status, 'rejected');
});
