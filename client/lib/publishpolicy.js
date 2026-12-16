'use strict';

// 发布策略单一来源：worker 与 publishflow 共用，避免两处判断漂移。
// 数据来自 formats.platformConf（mcp_route/auto_publish/requires/login_url/flow）+
// 两个历史硬编码名单（MANUAL_ONLY / DEFAULT_AUTO_PUBLISH）。

const formats = require('./formats');

// 缺封面确认/平台流程不适合无人值守的平台，即使 --auto-publish 也不点发布。
const MANUAL_ONLY = new Set(['baijiahao', 'toutiao', 'wechat', 'wechat_draft', 'oschina']);
// 已验证可自动发布的平台（未显式传 --auto-publish 时的默认集合）。
const DEFAULT_AUTO_PUBLISH = new Set(['jianshu', 'segmentfault']);

function policyFor(platform, opts = {}) {
  const conf = formats.platformConf(platform) || {};
  const req = conf.requires || {};
  const manualOnly = MANUAL_ONLY.has(platform);
  const draftByPlatform = conf.auto_publish === 'draft';
  // mode：auto 表示流程允许自动发布（仍需 flow active 且开关打开）；
  // draft_then_manual 表示只建草稿、固定停 needs_click_publish；manual_only 永不自动点发布。
  let mode = 'auto';
  if (manualOnly) mode = 'manual_only';
  else if (draftByPlatform || opts.draftOnly) mode = 'draft_then_manual';
  else if (opts.publish === false) mode = 'draft_then_manual';
  return {
    platform,
    name: conf.name || platform,
    mode,
    requires_cover: !!req.cover,
    requires_tags: !!req.tags,
    requires_category: !!req.category,
    login_url: conf.login_url || '',
    flow_id: conf.flow || null,
    auto_publish_allowed: !manualOnly && (!opts.draftOnly) && (opts.autoPublish === true
      || (Array.isArray(opts.autoPublishPlatforms)
        ? opts.autoPublishPlatforms.includes(platform)
        : DEFAULT_AUTO_PUBLISH.has(platform)))
      && opts.articleAutoPublish !== false,
  };
}

// 与旧 publishFromDraft 的判断保持一致，供 mcpworker 使用。
function autoPublishReason(platform, opts = {}) {
  const manualOnly = MANUAL_ONLY.has(platform);
  const allowed = !manualOnly && (opts.autoPublish === true
    || (opts.autoPublishPlatforms
      ? new Set(opts.autoPublishPlatforms).has(platform)
      : DEFAULT_AUTO_PUBLISH.has(platform)));
  if (opts.articleAutoPublish === false) return 'draft_only';
  if (!allowed || opts.draftOnly) return 'draft_only';
  return null;
}

// 把平台/扩展返回的自由文本归一成固定原因码（保留原 note 文案不变）。
function classifyReason(text) {
  const s = String(text || '');
  if (/短信验证|sms/i.test(s)) return 'sms_verify';
  if (/人机验证|验证码|captcha/i.test(s)) return 'captcha_required';
  if (/封面/.test(s)) return 'cover_required';
  if (/标签/.test(s)) return 'tags_required';
  if (/分类/.test(s)) return 'category_required';
  if (/未登录|请先登录|请登录|login/i.test(s)) return 'login_required';
  if (/被拒绝的文章|审核未通过|rejected/i.test(s)) return 'rejected_pending';
  if (/超时|timeout/i.test(s)) return 'timeout';
  return 'platform_failed';
}

module.exports = { MANUAL_ONLY, DEFAULT_AUTO_PUBLISH, policyFor, autoPublishReason, classifyReason };
