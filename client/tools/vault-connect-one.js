'use strict';

// 在 vault-cli run 的子进程内执行：平台 key 只在 env（vault 注入），不落 stdout。
// 用法：vault-cli run <MODEL_X_KEY> "node tools/vault-connect-one.js <vendor> <offering-json-base64>"
//   （vault-cli run 不透传自定义 env，故元数据走 argv；内容无密文）
// 输出：最后一行 JSON 结果（不含明文 key；vault-cli 仍会兜底脱敏）。
const fc = require('../lib/freeconnect');
const tx = require('../lib/tokenexchage');

(async () => {
  const vendor = String(process.argv[2] || '');
  const page = fc.pageFor(vendor);
  const out = { ok: false, vendor: vendor };
  if (!page) { out.error = '无 key 页映射'; console.log(JSON.stringify(out)); process.exit(2); }
  out.platform = page.platform;
  const raw = process.env[page.env];
  if (!raw) { out.error = 'vault 未注入 ' + page.env; console.log(JSON.stringify(out)); process.exit(3); }
  let offering = null;
  try { offering = JSON.parse(Buffer.from(String(process.argv[3] || ''), 'base64').toString('utf8') || 'null'); } catch (_) {}
  try {
    const tk = await tx.captureKey();
    if (!tk.ok) { out.error = 'tokenexchage 未登录: ' + String(tk.error || '').slice(0, 120); console.log(JSON.stringify(out)); process.exit(4); }
    Object.assign(out, await fc.publishKey(tk.key, page.platform, String(raw), offering));
  } catch (e) {
    out.ok = false; out.error = String(e.message || e).slice(0, 200);
  }
  console.log(JSON.stringify(out));
  process.exit(out.ok ? 0 : 5);
})();
