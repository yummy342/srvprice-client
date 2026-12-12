#!/usr/bin/env python3
"""Idempotent multimodal market patch for tokenexchage (/root/admin).

- usage_offering: modality, billing_mode, price_per_call
- subscription_routes: modality, model, billing_mode, price_per_call
- offerings/subscribe/listings: modality-aware
- market-settle: per_call branch
Usage: python3 patch_mm_market.py <root>
"""
import os
import shutil
import sys
import time

TS = time.strftime("%Y%m%d%H%M%S")


def backup(path):
    bak = path + ".bak-mm-" + TS
    if not os.path.exists(bak):
        shutil.copy2(path, bak)
    return bak


def rep_if(path, marker, old, new, label):
    s = open(path, encoding="utf-8").read()
    if marker in s:
        print("SKIP", label)
        return
    n = s.count(old)
    if n != 1:
        raise SystemExit("ANCHOR_FAIL %s: %d" % (label, n))
    open(path, "w", encoding="utf-8").write(s.replace(old, new, 1))
    print("PATCHED", label)


def patch_trade(root):
    p = os.path.join(root, "src/routes/trade-usage.js")
    backup(p)

    anchor = """  if (!(await hasCol('subscription_routes', 'offering_id'))) {
    await pool.execute('ALTER TABLE subscription_routes ADD COLUMN offering_id VARCHAR(36) NULL, ADD KEY idx_offering (offering_id)');
  }"""
    extra = anchor + """
  if (!(await hasCol('usage_offering', 'modality'))) {
    await pool.execute("ALTER TABLE usage_offering ADD COLUMN modality VARCHAR(16) NOT NULL DEFAULT 'chat', ADD COLUMN billing_mode VARCHAR(16) NOT NULL DEFAULT 'per_1m', ADD COLUMN price_per_call INT NULL, ADD KEY idx_key_modality (key_id, modality)");
  }
  if (!(await hasCol('subscription_routes', 'modality'))) {
    await pool.execute("ALTER TABLE subscription_routes ADD COLUMN modality VARCHAR(16) NOT NULL DEFAULT 'chat', ADD COLUMN model VARCHAR(128) NULL, ADD COLUMN billing_mode VARCHAR(16) NOT NULL DEFAULT 'per_1m', ADD COLUMN price_per_call INT NULL");
  }"""
    rep_if(p, "ADD COLUMN modality VARCHAR(16)", anchor, extra, "trade:ensureColumns")

    rep_if(p, "var modality = String(req.body.modality",
           """    var price = clampPrice(req.body.price_per_1m);
    var [u] = await pool.execute('SELECT api_key FROM api_keys WHERE api_key=? AND status=?', [api_key, 'active']);""",
           """    var modality = String(req.body.modality || 'chat').toLowerCase();
    if (['chat', 'image', 'video', 'embedding'].indexOf(modality) < 0) return res.json({code:400, msg:'unsupported modality'});
    var model = req.body.model ? String(req.body.model).slice(0, 128) : null;
    var billingMode = modality === 'chat' ? 'per_1m' : 'per_call';
    var price = clampPrice(req.body.price_per_1m);
    var pricePerCall = null;
    if (modality !== 'chat') {
      if (!model) return res.json({code:400, msg:'non-chat listing requires model'});
      pricePerCall = Math.max(1, Math.min(1000000, parseInt(req.body.price_per_call, 10) || 1));
    }""", "trade:offering-pre")

    rep_if(p, "AND modality=? AND COALESCE(model",
           "    var [dup] = await pool.execute('SELECT offering_id FROM usage_offering WHERE key_id=? AND enabled=1', [key_id]);",
           "    var [dup] = await pool.execute(\"SELECT offering_id FROM usage_offering WHERE key_id=? AND modality=? AND COALESCE(model,'')=? AND enabled=1\", [key_id, modality, model || '']);",
           "trade:dup")

    rep_if(p, "modality, billing_mode, price_per_call",
           """    await pool.execute(
      'INSERT INTO usage_offering (offering_id, seller, model, platform, pricing_json, key_id, key_preview, price_per_1m, enabled, listed_at) VALUES (?,?,NULL,?,?,?,?,?,1,CURRENT_TIMESTAMP)',
      [offering_id, api_key, k[0].platform ? String(k[0].platform).slice(0,50) : null, pricingJson, key_id, k[0].kp || null, price]);""",
           """    await pool.execute(
      'INSERT INTO usage_offering (offering_id, seller, model, platform, modality, billing_mode, price_per_call, pricing_json, key_id, key_preview, price_per_1m, enabled, listed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,1,CURRENT_TIMESTAMP)',
      [offering_id, api_key, model, k[0].platform ? String(k[0].platform).slice(0,50) : null, modality, billingMode, pricePerCall, pricingJson, key_id, k[0].kp || null, price]);""",
           "trade:insert")

    rep_if(p, "modality: modality",
           "    var out = {offering_id, platform: k[0].platform, key_preview: k[0].kp, price_per_1m: price};",
           "    var out = {offering_id, platform: k[0].platform, key_preview: k[0].kp, price_per_1m: price, modality: modality, model: model, billing_mode: billingMode, price_per_call: pricePerCall};",
           "trade:out")

    rep_if(p, "o.modality, o.billing_mode, o.price_per_call",
           "`SELECT o.offering_id, o.platform, o.model, o.key_id, o.key_preview, o.price_per_1m, o.tokens_served,",
           "`SELECT o.offering_id, o.platform, o.model, o.key_id, o.key_preview, o.price_per_1m, o.tokens_served, o.modality, o.billing_mode, o.price_per_call,",
           "trade:my-offerings-select")
    rep_if(p, "o.listed_at, o.pricing_json, o.modality",
           "`SELECT o.offering_id, o.platform, o.model, o.key_preview, o.price_per_1m, o.tokens_served, o.listed_at, o.pricing_json,",
           "`SELECT o.offering_id, o.platform, o.model, o.key_preview, o.price_per_1m, o.tokens_served, o.listed_at, o.pricing_json, o.modality, o.billing_mode, o.price_per_call,",
           "trade:listings-select")
    rep_if(p, "o.enabled, o.pricing_json, o.modality",
           "              o.offering_id, o.model, o.platform, o.key_preview, o.price_per_1m, o.enabled, o.pricing_json",
           "              o.offering_id, o.model, o.platform, o.key_preview, o.price_per_1m, o.enabled, o.pricing_json, o.modality, o.billing_mode, o.price_per_call",
           "trade:my-subs-select")

    rep_if(p, "o.model AS offering_model",
           "`SELECT o.offering_id, o.seller, o.platform, o.price_per_1m, o.pricing_json,",
           "`SELECT o.offering_id, o.seller, o.platform, o.price_per_1m, o.pricing_json, o.modality, o.model AS offering_model, o.billing_mode, o.price_per_call,",
           "trade:subscribe-select")

    rep_if(p, "routeTaskTypes",
           """    await conn.execute(
      'INSERT INTO subscription_routes (user_api_key, account, platform, key_id, endpoint, expires_at, task_types, priority, offering_id) VALUES (?,?,?,?,?,NULL,?,?,?)',
      [api_key, acct, off.platform, newKeyId, off.endpoint || null, 'coding,reasoning,writing,chat', mp[0].np, offering_id]);""",
           """    var routeTaskTypes = (off.modality && off.modality !== 'chat') ? off.modality : 'coding,reasoning,writing,chat';
    var routeModel = (off.modality && off.modality !== 'chat') ? (off.offering_model || off.model || null) : null;
    await conn.execute(
      'INSERT INTO subscription_routes (user_api_key, account, platform, key_id, endpoint, expires_at, task_types, priority, offering_id, modality, model, billing_mode, price_per_call) VALUES (?,?,?,?,?,NULL,?,?,?,?,?,?,?)',
      [api_key, acct, off.platform, newKeyId, off.endpoint || null, routeTaskTypes, mp[0].np, offering_id, off.modality || 'chat', routeModel, off.billing_mode || 'per_1m', off.price_per_call == null ? null : Number(off.price_per_call)]);""",
           "trade:subscribe-insert")

    rep_if(p, "modality: off.modality",
           "    res.json({code:200, data:{sub_id, offering_id, platform: off.platform, price_per_1m: Number(off.price_per_1m) || DEFAULT_PRICE_PER_1M}});",
           "    res.json({code:200, data:{sub_id, offering_id, platform: off.platform, price_per_1m: Number(off.price_per_1m) || DEFAULT_PRICE_PER_1M, modality: off.modality || 'chat', model: routeModel, billing_mode: off.billing_mode || 'per_1m', price_per_call: off.price_per_call == null ? null : Number(off.price_per_call)}});",
           "trade:subscribe-out")
    print("OK trade-usage.py")


def patch_settle(root):
    p = os.path.join(root, "src/lib/market-settle.js")
    backup(p)
    rep_if(p, "billingMode",
           "`SELECT s.sub_id, s.buyer, s.status, o.offering_id, o.seller, o.price_per_1m, o.pricing_json",
           "`SELECT s.sub_id, s.buyer, s.status, o.offering_id, o.seller, o.price_per_1m, o.pricing_json, o.billing_mode, o.price_per_call, o.modality",
           "settle:select")
    rep_if(p, "pricePerCall",
           """    const price = Number(sub.price_per_1m) || 0;
    if (price <= 0) { await conn.rollback(); return { sub_id: subId, skipped: 'no_price' }; }""",
           """    const billingMode = String(sub.billing_mode || 'per_1m');
    const price = Number(sub.price_per_1m) || 0;
    const pricePerCall = Number(sub.price_per_call) || 0;
    if (billingMode !== 'per_call' && price <= 0) { await conn.rollback(); return { sub_id: subId, skipped: 'no_price' }; }
    if (billingMode === 'per_call' && pricePerCall <= 0) { await conn.rollback(); return { sub_id: subId, skipped: 'no_price' }; }""",
           "settle:price")
    rep_if(p, "billingMode === 'per_call' ? calls * pricePerCall",
           """    const tokens = Number(usage[0] && usage[0].tokens) || 0;
    const calls = Number(usage[0] && usage[0].calls) || 0;
    if (tokens <= 0) { await conn.rollback(); return { sub_id: subId, skipped: 'no_usage' }; }

    const points = Math.ceil(tokens * price / 1e6);
    if (points <= 0) { await conn.rollback(); return { sub_id: subId, skipped: 'zero_points' }; }""",
           """    const tokens = Number(usage[0] && usage[0].tokens) || 0;
    const calls = Number(usage[0] && usage[0].calls) || 0;
    if (billingMode === 'per_call') {
      if (calls <= 0) { await conn.rollback(); return { sub_id: subId, skipped: 'no_usage' }; }
    } else if (tokens <= 0) { await conn.rollback(); return { sub_id: subId, skipped: 'no_usage' }; }

    const points = billingMode === 'per_call' ? calls * pricePerCall : Math.ceil(tokens * price / 1e6);
    if (points <= 0) { await conn.rollback(); return { sub_id: subId, skipped: 'zero_points' }; }""",
           "settle:points")
    rep_if(p, "billingMode !== 'per_call'",
           "      if (fp && fp.listing_quota_type === 'free') {",
           "      if (fp && fp.listing_quota_type === 'free' && billingMode !== 'per_call') {",
           "settle:free-skip")
    print("OK market-settle.js")


def main():
    if len(sys.argv) < 2:
        raise SystemExit("usage: patch_mm_market.py <root>")
    root = sys.argv[1]
    patch_trade(root)
    patch_settle(root)
    print("DONE (use node --check to validate JS)")


if __name__ == "__main__":
    main()
