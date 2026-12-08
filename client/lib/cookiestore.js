'use strict';

// Cookie 数据只落在用户 home 的独立目录里，绝不进 npm 包/仓库。
//   %LOCALAPPDATA%\srvprice-client\cookies\state.json  （cookies save/restore、watcher）
//   %LOCALAPPDATA%\srvprice-client\cookies\export-*.json（一次性 export）
// 目录 0700、文件 0600（Windows 上由 ACL 决定，这里尽力）。

const fs = require('fs');
const path = require('path');
const userconfig = require('./userconfig');

function dir() {
  return path.join(userconfig.home(), 'cookies');
}

function ensure() {
  const d = dir();
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

function stateFile() {
  return path.join(dir(), 'state.json');
}

function exportFile(name) {
  return path.join(dir(), name || 'export.json');
}

module.exports = { dir, ensure, stateFile, exportFile };
