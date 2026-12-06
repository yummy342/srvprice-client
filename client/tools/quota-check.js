'use strict';
// 用法（key 从环境变量注入，不进 argv）：
//   vault-cli run MODEL_OPENROUTER_KEY "node tools/quota-check.js openrouter http://127.0.0.1:18080"
const { checkQuota } = require('../lib/quota');
const vendor = process.argv[2] || '';
const proxy = process.argv[3] || '';
(async () => {
  const r = await checkQuota(vendor, { proxy });
  console.log(JSON.stringify(r));
})();
