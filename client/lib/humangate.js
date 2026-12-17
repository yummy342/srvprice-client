'use strict';

// 人机门（共享）：页面右下角弹卡片，用户完成后点「我已完成」；
// 登录门可注入 autoCheck 自动续跑；传 opts.probe 时还能按页面文字/URL 自动继续。
//
// exec(step, timeoutMs) 由调用方提供：
//   - CLI 里是 bc.execStep（走本地桥 HTTP）
//   - supervisor 里是进程内 bridge.exec

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function splitText(v) {
  return String(v || '').split('|').map((s) => s.trim()).filter(Boolean);
}

function makeWaitHuman(exec, options = {}) {
  const probe = typeof options.probe === 'function' ? options.probe : null;
  return async function waitHuman(step, ctx = {}) {
    const reason = ctx.reason || 'human_gate';
    const id = 'gate-' + (step.step_id || 'step') + '-' + reason;
    const message = ctx.message ||
      (step.login_wall && step.login_wall.message) ||
      (step.auto && step.auto.message) ||
      '请在页面上完成操作，完成后点「我已完成」';
    const title = ctx.title || 'srvprice';
    const shown = await exec({
      step_id: 'gate', do: { action: 'prompt', id, title, message },
      verify: { text: '' }, fail_when: {},
    }, 15000).catch((e) => ({ ok: false, error: e.message }));
    // 提示卡注入失败（如登录页禁止脚本注入）时：若有 autoCheck 就退化纯轮询等待，不提前放弃
    // （阿里云登录页实测 prompt 失败 → 4 秒就被判 needs_human；登录页本身仍开着等人登）。
    if (!shown || !shown.ok) {
      if (typeof ctx.autoCheck !== 'function') {
        return { ok: false, reason: 'prompt_failed', error: shown && shown.error };
      }
    }
    const timeoutMs = Math.max(5000, Number(
      (step.login_wall && step.login_wall.timeout_ms) ||
      (step.auto && step.auto.timeout_ms) || ctx.timeout_ms || 600000));
    const dismiss = () => exec({
      step_id: 'gate-dismiss', do: { action: 'prompt', id, dismiss: true },
      verify: { text: '' }, fail_when: {},
    }, 8000).catch(() => {});

    const auto = (ctx.sensitive ? null : step.auto) ||
      (reason === 'login_wall' && step.login_wall && step.login_wall.auto) || null;
    const texts = splitText((auto && auto.text) ||
      (reason === 'login_wall' ? (step.verify || {}).text : ''));
    const avoid = splitText(auto && auto.not_text);
    const urlContains = String((auto && auto.url_contains) || '');
    const autoEnabled = !!probe && (texts.length > 0 || avoid.length > 0 || !!urlContains);

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(1500);
      const ack = await exec({
        step_id: 'gate-ack', do: { action: 'ack_status', id },
        verify: { text: '' }, fail_when: {},
      }, 8000).catch(() => null);
      if (ack && ack.ok && ack.detail && ack.detail.acked) {
        await dismiss();
        return { ok: true, via: 'button' };
      }
      if (typeof ctx.autoCheck === 'function') {
        try {
          if (await ctx.autoCheck()) { await dismiss(); return { ok: true, via: 'auto_check' }; }
        } catch (_) { /* 继续等 */ }
      }
      if (autoEnabled) {
        try {
          const p = await probe();
          const text = (p && p.texts ? p.texts.join(' ') : String(p || ''));
          const urls = (p && p.urls) || [];
          const avoidHit = avoid.some((t) => text.includes(t));
          const textHit = texts.length ? texts.some((t) => text.includes(t)) : true;
          const urlHit = urlContains ? urls.some((u) => u.includes(urlContains)) : true;
          if (!avoidHit && textHit && urlHit) {
            await dismiss();
            return { ok: true, via: 'auto' };
          }
        } catch (_) { /* probe 失败继续等 */ }
      }
    }
    return { ok: false, reason: 'human_timeout' };
  };
}

module.exports = { makeWaitHuman, sleep, splitText };
