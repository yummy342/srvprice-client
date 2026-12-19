'use strict';

// 互动模块（videoengage / engagediscover / engagepolicy）共用的文件与 URL 工具。

const fs = require('fs');
const path = require('path');

function readJson(file, dft) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return dft; }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// 同一视频的身份：origin + path（去 query/hash；xsec_token / spm_id 这类参数每次抓取都可能变）。
// 仅用于去重与「同视频」限次判断，真正打开页面仍用原始 URL。
function normUrl(url) {
  try {
    const u = new URL(String(url || '').trim());
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch (_) {
    return String(url || '').trim();
  }
}

module.exports = { readJson, writeJsonAtomic, normUrl };
