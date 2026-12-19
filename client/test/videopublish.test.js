'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srvpc-video-'));
process.env.SRVPRICE_CLIENT_HOME = tmp;
const vp = require('../lib/videopublish');
const va = require('../lib/videoaccounts');
const mcp = require('../lib/video_mcp_server');
const flowsLib = require('../lib/flows');
const cfg = require('../lib/config');

const future = Math.floor(Date.now() / 1000) + 7 * 86400;

function makeVideo(name = 'v1.mp4') {
  const dir = path.join(tmp, 'task');
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
  const f = path.join(dir, 'out', name);
  fs.writeFileSync(f, 'fake-mp4-' + name);
  return { dir, file: f };
}

function writeAccount(platform, name, cookies) {
  const f = va.platformFile(platform, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ saved_at: '2026-12-18T00:00:00Z', cookies }));
}

test('视频/互动 flow：5 条发布 + 20 条互动全部加载且校验通过', () => {
  const flows = flowsLib.loadFlows(cfg.flowsDir());
  const want = [
    'bilibili.video.publish', 'douyin.video.publish', 'kuaishou.video.publish',
    'weixin-channels.video.publish', 'xiaohongshu.video.publish',
    'bilibili.engage.comment', 'bilibili.engage.like',
    'douyin.engage.comment', 'douyin.engage.like',
    'kuaishou.engage.comment', 'kuaishou.engage.like',
    'xiaohongshu.engage.comment', 'xiaohongshu.engage.like',
    'bilibili.engage.reply', 'bilibili.engage.comments', 'bilibili.engage.discover',
    'douyin.engage.reply', 'douyin.engage.comments', 'douyin.engage.discover',
    'kuaishou.engage.reply', 'kuaishou.engage.comments', 'kuaishou.engage.discover',
    'xiaohongshu.engage.reply', 'xiaohongshu.engage.comments', 'xiaohongshu.engage.discover',
  ];
  for (const id of want) {
    const hit = flows.find((x) => x.flow && x.flow.id === id);
    assert.ok(hit, '缺 flow ' + id);
    assert.deepEqual(hit.errors, [], id + ' 校验失败：' + hit.errors.join('; '));
  }
});

test('parseWhen / parseTags：相对时间、绝对时间、非法输入', () => {
  const t0 = Date.now();
  assert.ok(vp.parseWhen('now') >= t0);
  const m = vp.parseWhen('+10m');
  assert.ok(m >= t0 + 10 * 60000 - 1000 && m <= Date.now() + 10 * 60000 + 1000);
  const abs = vp.parseWhen('2026-12-18 09:00');
  assert.equal(new Date(abs).getHours(), 9);
  assert.throws(() => vp.parseWhen('not-a-time'), /时间格式/);
  assert.deepEqual(vp.parseTags('#产品, 演示  测试'), ['产品', '演示', '测试']);
  assert.deepEqual(vp.parseTags(['#产品', ' 演示 ']), ['产品', '演示']);
});

test('expandSpec：账号×平台展开 + stagger 错峰 + 标题上限硬校验', () => {
  const v = makeVideo();
  const jobs = vp.expandSpec({
    video: v.file, title: '产品演示', content: '正文', tags: ['产品'],
    accounts: ['a1', 'a2'], platforms: ['douyin', 'xiaohongshu'],
    publish_at: 'now', stagger_minutes: 5,
  });
  assert.equal(jobs.length, 4);
  assert.deepEqual(jobs.map((j) => j.account + ':' + j.platform), ['a1:douyin', 'a1:xiaohongshu', 'a2:douyin', 'a2:xiaohongshu']);
  for (let i = 1; i < jobs.length; i++) {
    assert.equal(jobs[i].publish_ts - jobs[i - 1].publish_ts, 5 * 60000);
  }
  // 小红书标题上限 20
  assert.throws(() => vp.expandSpec({
    video: v.file, title: '一二三四五六七八九十一二三四五六七八九十一', platforms: ['xiaohongshu'], publish_at: 'now',
  }), /上限 20/);
  assert.throws(() => vp.expandSpec({ video: path.join(tmp, 'nope.mp4'), title: 'x', platforms: ['douyin'] }), /video 不存在/);
  assert.throws(() => vp.expandSpec({ video: v.file, title: 'x', platforms: ['weibo'] }), /未知平台/);
});

test('expandSpec 对齐矩阵：某账号只在部分平台有快照时自动跳过其它平台', () => {
  writeAccount('douyin', 'phone1', [{ domain: '.douyin.com', name: 'sessionid', value: 's1', path: '/', expires: future }]);
  writeAccount('xiaohongshu', 'phone1', [{ domain: '.xiaohongshu.com', name: 'web_session', value: 's1', path: '/', expires: future }]);
  writeAccount('douyin', 'phone2', [{ domain: '.douyin.com', name: 'sessionid', value: 's2', path: '/', expires: future }]);
  const v = makeVideo();
  const jobs = vp.expandSpec({
    video: v.file, title: '演示', accounts: ['phone1', 'phone2'],
    platforms: ['douyin', 'xiaohongshu'], publish_at: 'now',
  });
  assert.deepEqual(jobs.map((j) => j.account + ':' + j.platform), ['phone1:douyin', 'phone1:xiaohongshu', 'phone2:douyin']);
});

test('addJobs 幂等：同视频+标题+账号+平台重复导入被跳过', () => {
  const v = makeVideo('idem.mp4');
  const jobs = vp.expandSpec({ video: v.file, title: '幂等测试', platforms: ['bilibili'], accounts: ['default'], publish_at: 'now' });
  const r1 = vp.addJobs(jobs);
  assert.equal(r1.added.length, 1);
  assert.equal(r1.skipped.length, 0);
  const r2 = vp.addJobs(jobs);
  assert.equal(r2.added.length, 0);
  assert.equal(r2.skipped.length, 1);
  // dry-run 不落库
  const before = vp.loadQueue().length;
  const r3 = vp.addJobs(vp.expandSpec({ video: v.file, title: '另一条', platforms: ['bilibili'], publish_at: 'now' }), { dryRun: true });
  assert.equal(r3.added.length, 1);
  assert.equal(vp.loadQueue().length, before);
});

test('tick：dry-run 只预览；live 按 flow 结果落状态（done/needs_login/needs_sms/needs_human）', async () => {
  vp.saveQueue([]);
  const v = makeVideo('tick.mp4');
  const mk = (title, platform) => vp.expandSpec({ video: v.file, title, platforms: [platform], accounts: ['default'], publish_at: 'now' })[0];
  const jobs = vp.expandSpec({
    video: v.file, title: '批量', accounts: ['default'],
    platforms: ['douyin', 'xiaohongshu', 'weixin-channels', 'kuaishou'], publish_at: '+1h',
  });
  vp.addJobs(jobs);
  const now = Date.now();
  const dry = await vp.tick({ live: false, now });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.due.length, 0); // 都在 1 小时后
  const later = now + 2 * 3600000;
  const dry2 = await vp.tick({ live: false, now: later });
  assert.equal(dry2.due.length, 4);

  const byPlatform = {
    douyin: { ok: true },
    xiaohongshu: { ok: false, reason: 'verify_failed', detail: { error: '请先登录小红书' } },
    'weixin-channels': { ok: false, reason: 'verify_failed', detail: { error: '需要手机短信验证' } },
    kuaishou: { ok: false, reason: 'verify_failed', detail: { error: '确认发布失败' }, results: [{ ok: true, step_id: 'click_publish' }] },
  };
  const live = await vp.tick({
    live: true, now: later,
    execFlow: async (job) => byPlatform[job.platform],
  });
  assert.equal(live.dry_run, false);
  assert.equal(live.results.length, 4);
  const q = vp.loadQueue();
  const st = Object.fromEntries(q.map((x) => [x.platform, x.status]));
  assert.equal(st.douyin, 'done');
  assert.equal(st.xiaohongshu, 'needs_login');
  assert.equal(st['weixin-channels'], 'needs_sms');
  assert.equal(st.kuaishou, 'needs_human');
  const done = q.find((x) => x.platform === 'douyin');
  assert.equal(done.attempts, 1);
  assert.ok(done.published_at);
  assert.ok(fs.existsSync(done.log));
  assert.ok(!fs.existsSync(vp.queueFile() + '.lock'));
  assert.ok(!fs.existsSync(path.join(tmp, 'video-tick.lock')));

  // retry / cancel 守卫
  assert.throws(() => vp.retryJob(done.id), /done 不可 retry/);
  assert.throws(() => vp.cancelJob(done.id), /done 不可取消/);
  const failed = q.find((x) => x.platform === 'xiaohongshu');
  assert.equal(vp.retryJob(failed.id).status, 'pending');
  const canceled = vp.cancelJob(failed.id);
  assert.equal(canceled.status, 'cancelled');
});

test('classifyFlowResult：错误归类', () => {
  assert.equal(vp.classifyFlowResult({ ok: true }).status, 'done');
  assert.equal(vp.classifyFlowResult({ ok: false, detail: { error: 'extension not connected' } }).status, 'needs_human');
  assert.equal(vp.classifyFlowResult({ ok: false, detail: { error: '请扫码登录' } }).status, 'needs_login');
  assert.equal(vp.classifyFlowResult({ ok: false, detail: { error: '触发人机验证' } }).status, 'needs_sms');
  assert.equal(vp.classifyFlowResult({ ok: false, reason: 'bridge_not_connected' }).status, 'needs_human');
  assert.equal(vp.classifyFlowResult({ ok: false, reason: 'x', detail: { error: 'selector not found' } }).status, 'failed');
});

test('videoaccounts：登录态判定看关键 cookie（游客 cookie 不算）', () => {
  assert.equal(va.isAuthed('douyin', [{ name: 'ttwid', value: 'guest' }]), false);
  assert.equal(va.isAuthed('douyin', [{ name: 'sessionid', value: '', }]), false);
  assert.equal(va.isAuthed('douyin', [{ name: 'sessionid', value: 'x', expires: 1 }]), false);
  assert.equal(va.isAuthed('douyin', [{ name: 'sessionid', value: 'x', expires: future }]), true);
  assert.equal(va.isAuthed('xiaohongshu', [{ name: 'web_session', value: 'x', expires: future }]), true);
  assert.equal(va.isAuthed('bilibili', [{ name: 'buvid3', value: 'guest' }]), false);
});

test('videoaccounts matrix：列对齐、游客账号不占列、order 控制顺序', () => {
  writeAccount('douyin', 'guest1', [{ domain: '.douyin.com', name: 'ttwid', value: 'g', path: '/', expires: future }]);
  writeAccount('bilibili', 'phone1', [{ domain: '.bilibili.com', name: 'SESSDATA', value: 'b1', path: '/', expires: future }]);
  const mx = va.matrix();
  assert.ok(mx.slots.some((s) => s.account === 'phone1' && s.platforms.includes('douyin') && s.platforms.includes('bilibili')));
  assert.ok(!mx.slots.some((s) => s.account === 'guest1'), '游客账号不应出现在矩阵');
  va.setOrder(['phone2', 'phone1']);
  const mx2 = va.matrix();
  const names = mx2.slots.map((s) => s.account);
  assert.ok(names.indexOf('phone2') < names.indexOf('phone1'));
  assert.equal(va.has('phone1', 'douyin'), true);
  assert.equal(va.has('guest1'), false);
});

test('video MCP：工具清单含矩阵/发布/状态/重试/取消/账号管理', () => {
  const names = mcp.toolList().map((t) => t.name);
  for (const n of [
    'video_accounts_matrix', 'video_accounts_list', 'video_publish', 'video_publish_status',
    'video_publish_retry', 'video_publish_cancel', 'video_publish_tick',
    'video_accounts_use', 'video_accounts_login', 'video_accounts_save',
  ]) assert.ok(names.includes(n), '缺 MCP 工具 ' + n);
});
