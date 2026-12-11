'use strict';

// 本节点实际桥端口(runtime.bridge_port)；否则 bridgeclient 默认 8790 可能被别的进程(如 aiglade.exe)占用 → 连错桥。
// 集中一处，避免各 caller 各写一份、口径漂移（Number.isFinite vs ||）。
module.exports = function bridgePort() {
  let p;
  try { p = require('./userconfig').runtime().bridge_port; } catch (_) {}
  if (!Number.isFinite(p)) { try { p = require('./config').defaultPort(); } catch (_) {} }
  return p;
};
