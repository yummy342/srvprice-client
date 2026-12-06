'use strict';

const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const notify = require('../lib/notify');

const R = {
  count: 2,
  items: [
    { type: 'expiry', vendor: 'qiniu', vendor_display: '七牛 Conatus Free', expires_at: '2026-12-31T15:59:59.000Z', days_left: 28 },
    { type: 'expired', vendor: 'x', vendor_display: 'X', expires_at: '2026-12-01T00:00:00.000Z', days_left: -1 }
  ]
};

test('notify：文本格式', () => {
  const t = notify.formatText(R);
  assert.match(t, /免费额度提醒（2 项）/);
  assert.match(t, /七牛 Conatus Free 2026-12-31（28 天）/);
  assert.match(t, /已过期 X 2026-12-01（-1 天）/);
});

test('notify：webhook payload（wecom/feishu/generic）', () => {
  assert.deepStrictEqual(notify.buildWebhookBody('wecom', {}, 'hi'), { msgtype: 'text', text: { content: 'hi' } });
  assert.deepStrictEqual(notify.buildWebhookBody('feishu', {}, 'hi'), { msg_type: 'text', content: { text: 'hi' } });
  assert.deepStrictEqual(notify.buildWebhookBody('generic', {}, 'hi'), { text: 'hi' });
  assert.deepStrictEqual(notify.buildWebhookBody('telegram', { chat_id: '1' }, 'hi'), { chat_id: '1', text: 'hi' });
});

test('notify：无配置/无提醒时跳过', async () => {
  const prev = process.env.SRVPRICE_REMINDER_CONFIG;
  process.env.SRVPRICE_REMINDER_CONFIG = path.join(os.tmpdir(), '__no_reminder_channel__.json');
  try {
    const empty = await notify.send({ count: 0, items: [] });
    assert.deepStrictEqual(empty, { ok: true, skipped: 'empty' });
    const none = await notify.send(R);
    assert.strictEqual(none.ok, true);
    assert.strictEqual(none.skipped, 'no_channel_config');
  } finally {
    if (prev === undefined) delete process.env.SRVPRICE_REMINDER_CONFIG;
    else process.env.SRVPRICE_REMINDER_CONFIG = prev;
  }
});

test('notify：smtp 缺密码时报错而不是静默成功', () => {
  const r = notify.sendSmtp({ host: 'h', from: 'a@b', to: 'c@d', pass_env: '__missing_pass__' }, 'hi');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /password missing/);
});
