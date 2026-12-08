'use strict';

const test = require('node:test');
const assert = require('node:assert');
const humana = require('../lib/humanactions');

test('classify 覆盖登录/验证码/授权/封面', () => {
  assert.strictEqual(humana.classify('未登录，请先登录知乎'), 'login');
  assert.strictEqual(humana.classify('出现滑块验证码'), 'captcha');
  assert.strictEqual(humana.classify('需要开启 debugger 权限'), 'authorization');
  assert.strictEqual(humana.classify('该账号未获授权'), 'authorization');
  assert.strictEqual(humana.classify('需要上传封面'), 'confirm_cover');
  assert.strictEqual(humana.classify('请人工点发布'), 'manual_publish');
});

test('fromJob 只对 needs_human 产出动作', () => {
  assert.strictEqual(humana.fromJob({ status: 'drafted' }), null);
  const a = humana.fromJob({
    id: 'j1', platform: 'zhihu', status: 'needs_human', account_id: 'acc1',
    note: '未登录，请先登录', raw: { draftUrl: 'https://x' },
  });
  assert.strictEqual(a.kind, 'login');
  assert.strictEqual(a.job_id, 'j1');
  assert.strictEqual(a.account_id, 'acc1');
});

test('fromJobs 使用平台登录页并去重', () => {
  const confs = { zhihu: { name: '知乎', login_url: 'https://www.zhihu.com/signin' } };
  const list = humana.fromJobs([
    { id: 'j1', platform: 'zhihu', status: 'needs_human', note: '请登录' },
    { id: 'j2', platform: 'zhihu', status: 'needs_human', note: '还是请登录' },
  ], confs);
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].url, 'https://www.zhihu.com/signin');
});

test('human_action 已指定 kind 时优先', () => {
  const a = humana.fromJob({
    id: 'j3', platform: 'x', status: 'needs_human',
    raw: { human_action: { kind: 'captcha', message: '过验证码', url: 'https://cap' } },
  });
  assert.strictEqual(a.kind, 'captcha');
  assert.strictEqual(a.url, 'https://cap');
});
