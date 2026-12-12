#!/usr/bin/env python3
"""Multimodal gateway patch (image first; Ark adapters included but gated).

- add getUserOwnKey / resolveImageSubscription / sleepMs helpers
- rewrite POST /images/generations: aliyun wanx async create+poll, Ark seedream sync,
  market image subscription first, own key fallback, agent_log attribution
- chat isolation: subscription_routes picks exclude non-chat modalities
Usage: python3 patch_mm_gateway.py <root>  (root=/root/admin)
"""
import os
import shutil
import sys
import time

TS = time.strftime("%Y%m%d%H%M%S")


def backup(path):
    bak = path + ".bak-mm-" + TS
    shutil.copy2(path, bak)
    return bak


def rep(path, old, new, label):
    s = open(path, encoding="utf-8").read()
    n = s.count(old)
    if n != 1:
        raise SystemExit("ANCHOR_FAIL %s: %d" % (label, n))
    open(path, "w", encoding="utf-8").write(s.replace(old, new, 1))
    print("PATCHED", label)


HELPERS = r'''
/* ── multimodal helpers (2026-12-12) ─────────────────────────────── */
async function getUserOwnKey(api_key, platform) {
  try {
    const [rows] = await pool.execute(
      "SELECT id, AES_DECRYPT(platform_key,'freemodel_key') AS k FROM user_keys " +
      "WHERE user_api_key IN " + ACCT_KEYS + " AND platform=? AND disabled=0 " +
      "AND IFNULL(source,'own') <> 'shared' " +
      "ORDER BY (quota_status='active') DESC, id DESC LIMIT 1",
      [api_key, platform]);
    if (rows.length && rows[0].k) return { key: Buffer.isBuffer(rows[0].k) ? rows[0].k.toString('utf8') : String(rows[0].k), key_id: rows[0].id };
  } catch (e) {}
  return null;
}

async function resolveImageSubscription(api_key, model) {
  try {
    const [rows] = await pool.execute(
      "SELECT sr.key_id, sr.offering_id, sr.platform, sr.price_per_call, uk.disabled AS key_disabled, uk.quota_status, " +
      "AES_DECRYPT(uk.platform_key,'freemodel_key') AS k " +
      "FROM subscription_routes sr JOIN usage_offering o ON o.offering_id=sr.offering_id " +
      "JOIN user_keys uk ON uk.id=sr.key_id " +
      "WHERE sr.user_api_key IN " + ACCT_KEYS + " AND sr.modality='image' " +
      "AND (sr.model IS NULL OR sr.model=? OR ? LIKE CONCAT(sr.model,'%')) " +
      "AND (sr.expires_at IS NULL OR sr.expires_at >= NOW()) " +
      "AND o.enabled=1 AND uk.disabled=0 AND IFNULL(uk.quota_status,'') <> 'exhausted' " +
      "ORDER BY sr.priority ASC LIMIT 1",
      [api_key, model, model]);
    if (!rows.length || !rows[0].k) return null;
    var r = rows[0];
    if (FREEQ.enabled() && await FREEQ.exhausted(pool, r.offering_id)) return null;
    return { key: Buffer.isBuffer(r.k) ? r.k.toString('utf8') : String(r.k), key_id: r.key_id, offering_id: r.offering_id, platform: r.platform, price_per_call: r.price_per_call };
  } catch (e) { return null; }
}

function sleepMs(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
'''


def patch_gateway(root):
    p = os.path.join(root, "src/routes/gateway.js")
    s = open(p, encoding="utf-8").read()
    if "resolveImageSubscription" in s:
        print("SKIP gateway (already patched)")
        return
    backup(p)

    # 1) helpers before getUserPlatformKey
    anchor = "async function getUserPlatformKey(api_key, platform) {"
    rep(p, anchor, HELPERS + "\n" + anchor, "gw:helpers")

    # 2) images route rewrite
    old = """router.post('/images/generations', async (req, res) => {
  try {
    const { api_key, model, prompt, size } = req.body;
    if (!api_key || !prompt) return res.json({code:400});
    const [u] = await pool.execute('SELECT * FROM api_keys WHERE api_key=? AND status=?', [api_key, 'active']);
    if (!u.length) return res.json({code:401});
    var dsKey = await getUserPlatformKey(api_key, 'aliyun');
    if (!dsKey) return res.json({code:400, msg:'请先添加阿里百炼平台Key'});
    const r = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/images/generations', {
      method:'POST', headers:{'Content-Type':'application/json','Authorization':'Bearer '+dsKey},
      body:JSON.stringify({model:model||'qwen-image', prompt, size:size||'1024x1024'})
    });
    res.json({code:200, data: await r.json()});
  } catch(e) { res.json({code:500}); }
});"""
    new = r"""router.post('/images/generations', async (req, res) => {
  try {
    var api_key = req.body.api_key;
    var model = String(req.body.model || '');
    var prompt = req.body.prompt;
    if (!api_key || !prompt) return res.json({code:400, msg:'missing api_key/prompt'});
    var [u] = await pool.execute('SELECT * FROM api_keys WHERE api_key=? AND status=?', [api_key, 'active']);
    if (!u.length) return res.json({code:401, msg:'invalid api_key'});
    var isArk = /^doubao-seedream/i.test(model);
    var isWanx = /^wanx-|^qwen-image/i.test(model);
    if (!isArk && !isWanx) return res.json({code:400, msg:'unsupported image model; supported: wanx-*, qwen-image*, doubao-seedream-*'});
    var platform = isArk ? 'bytedance' : 'aliyun';
    /* 市场订阅优先（image 路由），否则用自己的 key */
    var ki = await resolveImageSubscription(api_key, model);
    var offeringId = ki ? ki.offering_id : null;
    if (!ki) ki = await getUserOwnKey(api_key, platform);
    if (!ki || !ki.key) return res.json({code:400, msg: isArk ? '请先添加火山方舟平台Key' : '请先添加阿里百炼平台Key'});
    var key = ki.key;
    var out = null, status = 200;
    if (platform === 'aliyun') {
      var body = JSON.stringify({ model: model || 'wanx-poster-generation-v1', input: { prompt: prompt }, parameters: { size: req.body.size || '1024*1024', n: req.body.n || 1 } });
      var cr = await fetch('https://dashscope.aliyuncs.com/api/v1/services/aigc/text2image/image-synthesis', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key, 'X-DashScope-Async': 'enable' }, body: body,
        signal: AbortSignal.timeout(30000)
      });
      var cj = await cr.json().catch(function () { return {}; });
      var taskId = cj && cj.output && cj.output.task_id;
      if (!cr.ok || !taskId) {
        status = cr.status || 502;
        out = { code: status, msg: (cj && cj.message) || 'dashscope image create failed', up: cj };
      } else {
        var done = null;
        for (var i = 0; i < 90; i++) {
          await sleepMs(1500);
          var pr = await fetch('https://dashscope.aliyuncs.com/api/v1/tasks/' + encodeURIComponent(taskId), { headers: { 'Authorization': 'Bearer ' + key }, signal: AbortSignal.timeout(15000) });
          var pj = await pr.json().catch(function () { return {}; });
          var st = pj && pj.output && pj.output.task_status;
          if (st === 'SUCCEEDED' || st === 'FAILED' || st === 'CANCELED') { done = pj; break; }
        }
        if (!done) { status = 504; out = { code: 504, msg: 'image task timeout', task_id: taskId }; }
        else if (done.output.task_status !== 'SUCCEEDED') { status = 502; out = { code: 502, msg: (done.output && done.output.message) || 'image task failed', up: done }; }
        else { out = { code: 200, data: { task_id: taskId, status: 'SUCCEEDED', results: done.output.results || [], model: model, offering_id: offeringId || null } }; }
      }
    } else {
      var abody = JSON.stringify({ model: model, prompt: prompt, size: req.body.size || '1024x1024', response_format: req.body.response_format || 'url' });
      var ar = await fetch('https://ark.cn-beijing.volces.com/api/v3/images/generations', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key }, body: abody,
        signal: AbortSignal.timeout(120000)
      });
      var aj = await ar.json().catch(function () { return {}; });
      status = ar.status;
      out = ar.ok ? { code: 200, data: aj, offering_id: offeringId || null } : { code: status, msg: (aj && aj.error && aj.error.message) || 'ark image failed', up: aj };
    }
    try {
      await pool.execute(
        'INSERT INTO agent_log (user_api_key, model, platform, task, prompt_tokens, completion_tokens, total_tokens, offering_id, status) VALUES (?,?,?,?,?,?,?,?,?)',
        [api_key, model || 'wanx-poster-generation-v1', platform, 'mm:image', 0, 0, 0, offeringId || null, status === 200 ? 'success' : 'error']);
    } catch (_) {}
    if (status === 200 && offeringId) { try { await FREEQ.commit(pool, offeringId, 1); } catch (_) {} }
    res.status(status === 200 ? 200 : (status || 502)).json(out);
  } catch(e) { res.json({code:500, msg:String(e.message || e).slice(0,200)}); }
});"""
    rep(p, old, new, "gw:images")

    # 3) chat isolation (gateway /chat subscription query)
    old = "'SELECT platform, key_id, endpoint, expires_at, offering_id FROM subscription_routes WHERE ' + SCOPE_SQL + ' AND (expires_at IS NULL OR expires_at >= NOW()) ORDER BY priority ASC',"
    new = "'SELECT platform, key_id, endpoint, expires_at, offering_id FROM subscription_routes WHERE ' + SCOPE_SQL + \" AND (modality IS NULL OR modality='chat') AND (expires_at IS NULL OR expires_at >= NOW()) ORDER BY priority ASC\","
    rep(p, old, new, "gw:chat-filter")
    print("OK gateway.js")


def patch_anthropic(root):
    p = os.path.join(root, "src/routes/anthropic_endpoint.js")
    s = open(p, encoding="utf-8").read()
    if "(modality IS NULL OR modality='chat')" in s:
        print("SKIP anthropic (already filtered)")
        return
    backup(p)
    rep(p,
        "'SELECT key_id FROM subscription_routes WHERE user_api_key IN ' + ACCT_KEYS + ' AND platform=? AND (expires_at IS NULL OR expires_at >= NOW()) LIMIT 1'",
        "'SELECT key_id FROM subscription_routes WHERE user_api_key IN ' + ACCT_KEYS + \" AND platform=? AND (modality IS NULL OR modality='chat') AND (expires_at IS NULL OR expires_at >= NOW()) LIMIT 1\"",
        "cc:key-filter")
    rep(p,
        "\"SELECT endpoint FROM subscription_routes WHERE user_api_key IN \" + ACCT_KEYS + \" AND platform=? AND (expires_at IS NULL OR expires_at >= NOW()) LIMIT 1\"",
        "\"SELECT endpoint FROM subscription_routes WHERE user_api_key IN \" + ACCT_KEYS + \" AND platform=? AND (modality IS NULL OR modality='chat') AND (expires_at IS NULL OR expires_at >= NOW()) LIMIT 1\"",
        "cc:endpoint-filter")
    rep(p,
        "'SELECT platform, endpoint, key_id, offering_id, priority, expires_at FROM subscription_routes WHERE user_api_key IN ' + ACCT_KEYS + ' AND (expires_at IS NULL OR expires_at >= NOW()) ORDER BY priority ASC'",
        "'SELECT platform, endpoint, key_id, offering_id, priority, expires_at FROM subscription_routes WHERE user_api_key IN ' + ACCT_KEYS + \" AND (modality IS NULL OR modality='chat') AND (expires_at IS NULL OR expires_at >= NOW()) ORDER BY priority ASC\"",
        "cc:routes-filter")
    print("OK anthropic_endpoint.js")


def main():
    if len(sys.argv) < 2:
        raise SystemExit("usage: patch_mm_gateway.py <root>")
    root = sys.argv[1]
    patch_gateway(root)
    patch_anthropic(root)
    import py_compile
    py_compile.compile(os.path.join(root, "src/routes/gateway.js"), doraise=True)
    py_compile.compile(os.path.join(root, "src/routes/anthropic_endpoint.js"), doraise=True)
    print("COMPILE_OK")


if __name__ == "__main__":
    main()
