#!/usr/bin/env python3
"""Add Aliyun creative-poster endpoint + market modality support (43 /root/admin).

- trade-usage: allow modality 'poster'
- gateway: resolvePosterSubscription + POST /poster/generations (async create/poll)
Usage: python3 patch_mm_poster.py <root>
"""
import os
import shutil
import sys
import time

TS = time.strftime("%Y%m%d%H%M%S")


def backup(path):
    bak = path + ".bak-mmposter-" + TS
    if not os.path.exists(bak):
        shutil.copy2(path, bak)
    return bak


def rep(path, old, new, label):
    s = open(path, encoding="utf-8").read()
    n = s.count(old)
    if n != 1:
        raise SystemExit("ANCHOR_FAIL %s: %d" % (label, n))
    open(path, "w", encoding="utf-8").write(s.replace(old, new, 1))
    print("PATCHED", label)


HELPER = r'''
async function resolvePosterSubscription(api_key, model) {
  try {
    const [rows] = await pool.execute(
      "SELECT sr.key_id, sr.offering_id, sr.platform, sr.price_per_call, uk.disabled AS key_disabled, uk.quota_status, " +
      "AES_DECRYPT(uk.platform_key,'freemodel_key') AS k " +
      "FROM subscription_routes sr JOIN usage_offering o ON o.offering_id=sr.offering_id " +
      "JOIN user_keys uk ON uk.id=sr.key_id " +
      "WHERE sr.user_api_key IN " + ACCT_KEYS + " AND sr.modality='poster' " +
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
'''

ROUTE = r'''
router.post('/poster/generations', async (req, res) => {
  try {
    var api_key = req.body.api_key;
    var model = 'wanx-poster-generation-v1';
    var title = req.body.title;
    if (!api_key || !title) return res.json({code:400, msg:'missing api_key/title'});
    var [u] = await pool.execute('SELECT * FROM api_keys WHERE api_key=? AND status=?', [api_key, 'active']);
    if (!u.length) return res.json({code:401, msg:'invalid api_key'});
    var ki = await resolvePosterSubscription(api_key, model);
    var offeringId = ki ? ki.offering_id : null;
    if (!ki) ki = await getUserOwnKey(api_key, 'aliyun');
    if (!ki || !ki.key) return res.json({code:400, msg:'请先添加阿里百炼平台Key'});
    var input = {
      title: String(title).slice(0, 30),
      sub_title: req.body.sub_title ? String(req.body.sub_title).slice(0, 30) : undefined,
      body_text: req.body.body_text ? String(req.body.body_text).slice(0, 50) : undefined,
      prompt_text_zh: req.body.prompt_text_zh ? String(req.body.prompt_text_zh).slice(0, 50) : undefined,
      prompt_text_en: req.body.prompt_text_en ? String(req.body.prompt_text_en).slice(0, 80) : undefined,
      wh_ratios: req.body.wh_ratios || '竖版',
      lora_name: req.body.lora_name || undefined,
      lora_weight: req.body.lora_weight,
      ctrl_ratio: req.body.ctrl_ratio,
      ctrl_step: req.body.ctrl_step,
      generate_mode: req.body.generate_mode || 'generate',
      generate_num: req.body.generate_num || 1
    };
    Object.keys(input).forEach(function (k) { if (input[k] === undefined) delete input[k]; });
    var body = JSON.stringify({ model: model, input: input, parameters: {} });
    var cr = await fetch('https://dashscope.aliyuncs.com/api/v1/services/aigc/text2image/image-synthesis', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + ki.key, 'X-DashScope-Async': 'enable' }, body: body,
      signal: AbortSignal.timeout(30000)
    });
    var cj = await cr.json().catch(function () { return {}; });
    var taskId = cj && cj.output && cj.output.task_id;
    var out = null, status = 200;
    if (!cr.ok || !taskId) {
      status = cr.status || 502;
      out = { code: status, msg: (cj && cj.message) || 'poster create failed', up: cj };
    } else {
      var done = null;
      for (var i = 0; i < 90; i++) {
        await sleepMs(1500);
        var pr = await fetch('https://dashscope.aliyuncs.com/api/v1/tasks/' + encodeURIComponent(taskId), { headers: { 'Authorization': 'Bearer ' + ki.key }, signal: AbortSignal.timeout(15000) });
        var pj = await pr.json().catch(function () { return {}; });
        var st = pj && pj.output && pj.output.task_status;
        if (st === 'SUCCEEDED' || st === 'FAILED' || st === 'CANCELED') { done = pj; break; }
      }
      if (!done) { status = 504; out = { code: 504, msg: 'poster task timeout', task_id: taskId }; }
      else if (done.output.task_status !== 'SUCCEEDED') { status = 502; out = { code: 502, msg: (done.output && done.output.message) || 'poster task failed', up: done }; }
      else { out = { code: 200, data: { task_id: taskId, status: 'SUCCEEDED', results: done.output.results || [], model: model, offering_id: offeringId || null } }; }
    }
    try {
      await pool.execute(
        'INSERT INTO agent_log (user_api_key, model, platform, task, prompt_tokens, completion_tokens, total_tokens, offering_id, status) VALUES (?,?,?,?,?,?,?,?,?)',
        [api_key, model, 'aliyun', 'mm:poster', 0, 0, 0, offeringId || null, status === 200 ? 'success' : 'error']);
    } catch (_) {}
    if (status === 200 && offeringId) { try { await FREEQ.commit(pool, offeringId, 1); } catch (_) {} }
    res.status(status === 200 ? 200 : (status || 502)).json(out);
  } catch (e) { res.json({code:500, msg:String(e.message || e).slice(0,200)}); }
});
'''


def main():
    if len(sys.argv) < 2:
        raise SystemExit("usage: patch_mm_poster.py <root>")
    root = sys.argv[1]
    gw = os.path.join(root, "src/routes/gateway.js")
    tu = os.path.join(root, "src/routes/trade-usage.js")

    s = open(gw, encoding="utf-8").read()
    if "resolvePosterSubscription" in s:
        print("SKIP gateway poster")
    else:
        backup(gw)
        rep(gw, "function sleepMs(ms)",
            HELPER + "\nfunction sleepMs(ms)", "gw:poster-helper")
        anchor = "// Video generation\nrouter.post('/video/generations'"
        if anchor not in s:
            raise SystemExit("ANCHOR_FAIL poster route insertion")
        rep(gw, anchor, ROUTE + "\n" + anchor, "gw:poster-route")
        print("OK gateway")

    s = open(tu, encoding="utf-8").read()
    old = "['chat', 'image', 'video', 'embedding']"
    if "'poster'" in s:
        print("SKIP trade modality")
    else:
        backup(tu)
        rep(tu, old, "['chat', 'image', 'video', 'embedding', 'poster']", "trade:poster-modality")
        print("OK trade-usage")

    import py_compile
    print("DONE (use node --check)")


if __name__ == "__main__":
    main()
