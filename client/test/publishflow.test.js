'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srvpc-wf-'));
process.env.SRVPRICE_CLIENT_HOME = tmp;
const pf = require('../lib/publishflow');
const ledger = require('../lib/publishledger');
const { STATES } = pf;

function baseDeps(over = {}) {
  const calls = { submit: 0, verify: 0, poll: 0 };
  const d = Object.assign({
    getAuth: async () => ({ logged_in: true }),
    getFlow: async () => ({ status: 'active' }),
    submit: async (req) => {
      calls.submit++;
      return {
        ok: true, article_id: 'a1',
        jobs: req.platforms.map((p) => ({ id: 'j-' + p, platform: p, status: 'published', url: 'https://example.com/p/' + p, note: '' })),
      };
    },
    verifyUrl: async (u) => { calls.verify++; return { ok: true, http_status: 200, final_url: u }; },
    _calls: calls,
  }, over);
  return d;
}

test('workflow: auto 平台发布成功 → verified + done，并写账本', async () => {
  const d = baseDeps();
  const r = await pf.run({ title: '标题', body_md: '# 标题\n正文', platforms: ['jianshu'], publish: true }, d);
  assert.equal(r.status, 'done');
  assert.equal(r.platforms.jianshu.state, STATES.VERIFIED);
  assert.equal(r.platforms.jianshu.http_status, 200);
  assert.equal(d._calls.submit, 1);
  assert.equal(d._calls.verify, 1);
  const st = ledger.loadState(r.run_id);
  assert.equal(st.status, 'done');
  const steps = ledger.readSteps(r.run_id);
  assert(steps.some((s) => s.to === STATES.VERIFIED && s.action === 'verify'));
  assert(steps.some((s) => s.to === STATES.PREFLIGHT));
});

test('workflow: flow 为 draft 时 publish 模式提交草稿，终态 needs_click_publish', async () => {
  let submits = 0;
  const d = baseDeps({
    getFlow: async () => ({ status: 'draft' }),
    submit: async (req) => { submits++; return { ok: false, article_id: 'a9', jobs: req.platforms.map((p) => ({ id: 'jz', platform: p, status: 'drafted', last_error: '草稿已建：https://zhuanlan.zhihu.com/p/9（未自动发布：flow_not_active）；页面已打开' })) }; },
  });
  const r = await pf.run({ title: 't', body_md: '正文', platforms: ['zhihu'], tags: ['AI'], publish: true }, d);
  assert.equal(r.platforms.zhihu.state, STATES.NEEDS_CLICK_PUBLISH);
  assert.equal(r.platforms.zhihu.reason_code, 'flow_not_active');
  assert.equal(r.platforms.zhihu.draft_url, 'https://zhuanlan.zhihu.com/p/9');
  assert.equal(submits, 1, '应提交草稿而不是 preflight 拦掉');
  assert.equal(r.human_actions[0].url, 'https://zhuanlan.zhihu.com/p/9');
});

test('workflow: 未登录停 needs_login，不 submit', async () => {
  const d = baseDeps({ getAuth: async () => ({ logged_in: false, detail: 'not logged in' }) });
  const r = await pf.run({ title: 't', body_md: '正文', platforms: ['zhihu'], tags: ['AI'], publish: true }, d);
  assert.equal(r.platforms.zhihu.state, STATES.NEEDS_LOGIN);
  assert.equal(r.platforms.zhihu.reason_code, 'login_required');
  assert.equal(d._calls.submit, 0);
  assert.equal(r.status, 'needs_human');
});

test('workflow: 缺封面/标签只记 warning，不拦 preflight', async () => {
  const d = baseDeps();
  const r = await pf.run({ title: 't', body_md: '正文', platforms: ['xiaohongshu', 'zhihu'], publish: false, dryRun: true }, d);
  assert.equal(r.platforms.xiaohongshu.state, STATES.READY);
  assert.equal(r.platforms.zhihu.state, STATES.READY);
  assert.ok(r.warnings.some((w) => /cover_missing/.test(w)));
  assert.ok(r.warnings.some((w) => /tags_missing/.test(w)));
  assert.equal(d._calls.submit, 0);
});

test('workflow: 草稿模式不要求 flow active，drafted 停 needs_click_publish', async () => {
  const d = baseDeps({
    getFlow: async () => ({ status: 'draft' }),
    submit: async (req) => ({ ok: false, article_id: 'a2', jobs: req.platforms.map((p) => ({ id: 'j2', platform: p, status: 'drafted', url: 'https://zhuanlan.zhihu.com/p/1', note: '草稿已建（未自动发布：flow_not_active）' })) }),
  });
  const r = await pf.run({ title: 't', body_md: '正文', platforms: ['zhihu'], tags: ['AI'], publish: false }, d);
  assert.equal(r.platforms.zhihu.state, STATES.NEEDS_CLICK_PUBLISH);
  assert.equal(r.platforms.zhihu.draft_url, 'https://zhuanlan.zhihu.com/p/1');
  assert.equal(r.status, 'needs_human');
});

test('workflow: dry-run 只做 preflight，不 submit 也不写 state 文件', async () => {
  const d = baseDeps();
  const r = await pf.run({ title: 't', body_md: '正文', platforms: ['jianshu'], publish: true, dryRun: true }, d);
  assert.equal(r.dry_run, true);
  assert.equal(r.platforms.jianshu.state, STATES.READY);
  assert.equal(d._calls.submit, 0);
  assert.equal(r.state_file, null);
});

test('workflow: CSDN 短信验证 → needs_sms', async () => {
  const d = baseDeps({
    submit: async (req) => ({ ok: false, jobs: req.platforms.map((p) => ({ id: 'jc', platform: p, status: 'needs_human', note: 'csdn[default] 账号需先完成短信验证' })) }),
  });
  const r = await pf.run({ title: 't', body_md: '正文', platforms: ['csdn'], publish: true }, d);
  assert.equal(r.platforms.csdn.state, STATES.NEEDS_SMS);
  assert.equal(r.platforms.csdn.reason_code, 'sms_verify');
});

test('workflow: 已发布但 URL 校验失败 → needs_human verify_failed', async () => {
  const d = baseDeps({ verifyUrl: async () => ({ ok: false, http_status: 404 }) });
  const r = await pf.run({ title: 't', body_md: '正文', platforms: ['jianshu'], publish: true }, d);
  assert.equal(r.platforms.jianshu.state, STATES.NEEDS_HUMAN);
  assert.equal(r.platforms.jianshu.reason_code, 'verify_failed');
  assert.equal(r.platforms.jianshu.http_status, 404);
});

test('workflow: 瞬态失败 → retry_wait，达到 maxAttempts → failed', async () => {
  const d = baseDeps({
    maxAttempts: 2,
    submit: async (req) => ({ ok: false, jobs: req.platforms.map((p) => ({ id: 'j', platform: p, status: 'failed', note: 'publisher 请求超时' })) }),
  });
  const r1 = await pf.run({ title: 't', body_md: '正文', platforms: ['jianshu'], publish: true }, d);
  assert.equal(r1.platforms.jianshu.state, STATES.RETRY_WAIT);
  assert.equal(r1.platforms.jianshu.attempts, 1);
  const r2 = await pf.resume(r1.run_id, { force: true }, d);
  assert.equal(r2.platforms.jianshu.state, STATES.FAILED);
  assert.equal(r2.platforms.jianshu.reason_code, 'retry_exhausted');
});

test('workflow: resume 从 needs_login 恢复并只提交未完成平台', async () => {
  let logged = false;
  const submitted = [];
  const d = baseDeps({
    getAuth: async () => ({ logged_in: logged }),
    submit: async (req) => {
      submitted.push(...req.platforms);
      return { ok: true, jobs: req.platforms.map((p) => ({ id: 'j-' + p, platform: p, status: 'published', url: 'https://example.com/x', note: '' })) };
    },
  });
  const r1 = await pf.run({ title: 't', body_md: '正文', platforms: ['zhihu'], tags: ['AI'], publish: true }, d);
  assert.equal(r1.platforms.zhihu.state, STATES.NEEDS_LOGIN);
  logged = true;
  const r2 = await pf.resume(r1.run_id, {}, d);
  assert.equal(r2.status, 'done');
  assert.deepEqual(submitted, ['zhihu']);
  const r3 = await pf.resume(r1.run_id, {}, d);
  assert.equal(r3.idempotent, true);
  assert.deepEqual(submitted, ['zhihu'], '完成后再 resume 不重复提交');
});

test('workflow: tick 轮询 submitted job → verified', async () => {
  let jobStatus = 'queued';
  const d = baseDeps({
    submit: async (req) => ({ ok: true, jobs: req.platforms.map((p) => ({ id: 'jq', platform: p, status: jobStatus, note: '' })) }),
    pollJobs: async () => [{ id: 'jq', platform: 'jianshu', status: jobStatus, url: 'https://example.com/p/jq', note: '' }],
  });
  const r = await pf.run({ title: 't', body_md: '正文', platforms: ['jianshu'], publish: true }, d);
  assert.equal(r.platforms.jianshu.state, STATES.SUBMITTED);
  assert.equal(r.status, 'waiting');
  jobStatus = 'published';
  const t = await pf.tick({}, d);
  assert(t.checked >= 1);
  const st = ledger.loadState(r.run_id);
  assert.equal(st.platforms.jianshu.state, STATES.VERIFIED);
  assert.equal(st.status, 'done');
});

test('workflow: publisher 原始 job（last_error/result_raw）能映射草稿与原因码', () => {
  const drafted = pf.mapJobState({ id: 'j1', platform: 'zhihu', status: 'drafted', last_error: '草稿已建：https://zhuanlan.zhihu.com/p/123（未自动发布：draft_only）；页面已打开', result_raw: '{"draftUrl":"https://zhuanlan.zhihu.com/p/123"}' }, {}, false);
  assert.equal(drafted.state, STATES.NEEDS_CLICK_PUBLISH);
  assert.equal(drafted.draft_url, 'https://zhuanlan.zhihu.com/p/123');
  const failedCover = pf.mapJobState({ id: 'j2', platform: 'baijiahao', status: 'failed', last_error: '百家号直接发布需要文章封面，请先添加封面后重试' }, {}, false);
  assert.equal(failedCover.state, STATES.FAILED);
  assert.equal(failedCover.reason_code, 'cover_required');
  const sms = pf.mapJobState({ id: 'j3', platform: 'csdn', status: 'needs_human', last_error: 'csdn[default] 账号需先完成短信验证' }, {}, true);
  assert.equal(sms.state, STATES.NEEDS_SMS);
});

test('workflow: 失败原因汇总按 reason_code 计数', async () => {
  const d = baseDeps({ getAuth: async () => ({ logged_in: false }) });
  const r = await pf.run({ title: 't', body_md: '正文', platforms: ['zhihu', 'juejin'], publish: true }, d);
  assert.equal(r.summary.counts.login_required, 2);
});

test('workflow: resume 不能把草稿 run 升级为发布（F3）', async () => {
  const d = baseDeps({
    submit: async (req) => ({ ok: false, jobs: req.platforms.map((p) => ({ id: 'jd', platform: p, status: 'drafted', draft_url: 'https://x/1', note: '草稿已建' })) }),
  });
  const r = await pf.run({ title: 't', body_md: '正文', platforms: ['zhihu'], tags: ['AI'], publish: false }, d);
  assert.equal(r.platforms.zhihu.state, STATES.NEEDS_CLICK_PUBLISH);
  await assert.rejects(() => pf.resume(r.run_id, { publish: true }, d), /拒绝：resume 不能/);
});

test('workflow: 已有 job 的 needs_click_publish resume 不重复提交（F2）', async () => {
  let submits = 0;
  const d = baseDeps({
    submit: async (req) => { submits++; return { ok: false, jobs: req.platforms.map((p) => ({ id: 'jd', platform: p, status: 'drafted', last_error: '草稿已建：https://x/1（未自动发布：flow_not_active）' })) }; },
  });
  const r = await pf.run({ title: 't', body_md: '正文', platforms: ['zhihu'], tags: ['AI'], publish: false }, d);
  assert.equal(submits, 1);
  const r2 = await pf.resume(r.run_id, {}, d);
  assert.equal(submits, 1, 'resume 不应对已有 job 的待人工平台重新 submit');
  assert.equal(r2.platforms.zhihu.state, STATES.NEEDS_CLICK_PUBLISH);
});

test('workflow: 无 verifyUrl 适配器不伪造 verified（F5）', async () => {
  const d = baseDeps({ verifyUrl: undefined });
  const r = await pf.run({ title: 't', body_md: '正文', platforms: ['jianshu'], publish: true }, d);
  assert.equal(r.platforms.jianshu.state, STATES.NEEDS_HUMAN);
  assert.equal(r.platforms.jianshu.reason_code, 'verify_failed');
});

test('workflow: dry-run 不写 ledger 文件（F8）', async () => {
  const ledger = require('../lib/publishledger');
  const before = ledger.listRuns({ limit: 1000 }).length;
  const d = baseDeps();
  await pf.run({ title: 't', body_md: '正文', platforms: ['jianshu'], publish: true, dryRun: true }, d);
  assert.equal(ledger.listRuns({ limit: 1000 }).length, before);
});
