'use strict';

// 子进程：由 `vault-cli run <MODEL_*_KEY> "node tools/tx-from-vault.js"` 调起。
// 平台 key 来自 vault 注入的 env（KEY_ENV）；tokenexchage api_key 来自 TX_API_KEY（父进程经 env 传入）。
// 只把结果（masked）打到 stdout；原始 key 只在子进程 env 内，不落父进程/日志。
const tx = require('../lib/tokenexchage');

(async () => {
  const keyEnv = process.env.KEY_ENV || 'MODEL_API_KEY';
  const vendorKey = process.env[keyEnv] || '';
  const apiKey = process.env.TX_API_KEY || '';
  const platform = process.env.TX_PLATFORM || '';
  let offering = {};
  try { offering = JSON.parse(process.env.TX_OFFERING || '{}'); } catch (_) {}
  if (!vendorKey || !apiKey || !platform) {
    console.log(JSON.stringify({ ok: false, error: 'missing env (key/tx/platform)' }));
    process.exit(2);
  }
  const out = { platform: platform };
  const add = await tx.addKey(apiKey, platform, vendorKey);
  out.add_key = add.ok ? 'ok' : ('fail:' + add.msg);
  if (!add.ok) { console.log(JSON.stringify(Object.assign({ ok: false }, out))); process.exit(0); }
  const keyId = await tx.findKeyId(apiKey, platform);
  out.key_id = keyId;
  if (!keyId) { console.log(JSON.stringify(Object.assign({ ok: false, error: 'no key_id' }, out))); process.exit(0); }
  const hasQuota = !!offering.has_quota;
  const payload = hasQuota
    ? Object.assign({ key_id: keyId, price_per_1m: 1, listing_quota_type: 'free', quota_source: 'srvprice_client_free_quota' }, offering)
    : { key_id: keyId, price_per_1m: 1 };
  delete payload.has_quota;
  const cr = await tx.createOffering(apiKey, payload);
  console.log(JSON.stringify(Object.assign({ ok: cr.ok, list_as: hasQuota ? 'free' : 'paid', data: cr.data, msg: cr.msg }, out)));
})().catch((e) => {
  console.log(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
  process.exit(1);
});
