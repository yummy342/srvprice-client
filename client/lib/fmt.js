'use strict';

// 共用数字格式化（避免 plans / free_summary 两份实现取整不一致）。
function fmtTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n >= 1e8) return (n / 1e8).toFixed(2).replace(/\.?0+$/, '') + ' 亿';
  if (n >= 1e4) return (n / 1e4).toFixed(0) + ' 万';
  return String(n);
}

module.exports = { fmtTokens };
