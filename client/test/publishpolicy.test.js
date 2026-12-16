'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const policy = require('../lib/publishpolicy');

test('policy: manual_only 平台永不自动发布', () => {
  const p = policy.policyFor('oschina', { publish: true });
  assert.equal(p.mode, 'manual_only');
  assert.equal(policy.autoPublishReason('oschina', { autoPublish: true }), 'draft_only');
});

test('policy: 平台前置条件从 formats 读取', () => {
  const zh = policy.policyFor('zhihu', { publish: true });
  assert.equal(zh.requires_tags, true);
  assert.equal(zh.requires_cover, false);
  assert.equal(zh.flow_id, 'zhihu.publish');
  const xhs = policy.policyFor('xiaohongshu', { publish: true });
  assert.equal(xhs.requires_cover, true);
  assert.equal(xhs.mode, 'draft_then_manual');
});

test('policy: autoPublishReason 保持旧 worker 语义', () => {
  assert.equal(policy.autoPublishReason('jianshu', {}), null, '默认名单允许');
  assert.equal(policy.autoPublishReason('zhihu', {}), 'draft_only', '非默认名单');
  assert.equal(policy.autoPublishReason('zhihu', { autoPublish: true }), null);
  assert.equal(policy.autoPublishReason('zhihu', { autoPublish: true, draftOnly: true }), 'draft_only');
  assert.equal(policy.autoPublishReason('zhihu', { autoPublish: true, articleAutoPublish: false }), 'draft_only');
  assert.equal(policy.autoPublishReason('baijiahao', { autoPublish: true }), 'draft_only');
});

test('policy: publish=false 时为草稿模式', () => {
  const p = policy.policyFor('zhihu', { publish: false });
  assert.equal(p.mode, 'draft_then_manual');
});
