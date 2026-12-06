'use strict';
// 发布失败分类：决定重试/开登录窗/降级/人工。只在 worker 侧使用，不影响平台。
function classify(text) {
  const t = String(text || '');
  if (/登录|login|signin|401|未授权|unauthor/i.test(t)) {
    return { kind: 'login', retryable: true, action: 'open_login' };
  }
  if (/违禁|敏感|审核不通过|不符合|内容违规|不予推荐|rejected|blocked/i.test(t)) {
    return { kind: 'forbidden', retryable: false, action: 'human_and_lexicon' };
  }
  if (/timeout|ECONN|ETIMEDOUT|网络|connect|不可达/i.test(t)) {
    return { kind: 'network', retryable: true, action: 'requeue' };
  }
  if (/selector|not found|找不到|页面结构|元素不存在|定位失败/i.test(t)) {
    return { kind: 'platform_changed', retryable: false, action: 'degrade' };
  }
  return { kind: 'unknown', retryable: false, action: 'needs_human' };
}

module.exports = { classify };
