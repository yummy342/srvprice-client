'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseWebhook, buildAnnouncement, sendAnnouncement, uploadFile, notify } = require('../lib/release/wecom');

function res(body) {
  return { status: 200, ok: true, headers: {}, text: async () => JSON.stringify(body) };
}
const WEBHOOK = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc-123';

test('parseWebhook 只接受企业微信群机器人地址', () => {
  assert.strictEqual(parseWebhook(WEBHOOK).key, 'abc-123');
  assert.throws(() => parseWebhook('https://evil.test/cgi-bin/webhook/send?key=x'), /企业微信/);
  assert.throws(() => parseWebhook('https://qyapi.weixin.qq.com/cgi-bin/webhook/send'), /key/);
});

test('buildAnnouncement 含标题/版本/链接并裁剪到 4096 字节', () => {
  const text = buildAnnouncement({
    title: 'demo', version: '1.2.3',
    lines: ['修复 A', '新增 B'],
    releaseUrl: 'https://github.com/o/r/releases/tag/v1.2.3',
    npmUrl: 'https://www.npmjs.com/package/demo/v/1.2.3',
    artifactName: 'demo.zip', artifactBytes: 1048576, artifactSha256: 'abcdef1234567890',
  });
  assert.match(text, /demo 1\.2\.3/);
  assert.match(text, /GitHub Release/);
  assert.match(text, /demo\.zip/);
  assert.ok(Buffer.byteLength(text) <= 4096);
  const clipped = buildAnnouncement({ title: 'x', lines: [ 'a'.repeat(5000) ] });
  assert.ok(Buffer.byteLength(clipped) <= 4096);
});

test('sendAnnouncement 发送 markdown_v2；93000 不重试；45009 重试一次', async () => {
  let seen = null;
  const okFetch = async (url, init) => { seen = { url, body: JSON.parse(init.body) }; return res({ errcode: 0 }); };
  const w = parseWebhook(WEBHOOK);
  const r = await sendAnnouncement(w, { title: 't', version: '1' }, { fetchImpl: okFetch });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(seen.body.msgtype, 'markdown_v2');

  let n = 0;
  const badKey = await sendAnnouncement(w, { title: 't' }, {
    fetchImpl: async () => { n++; return res({ errcode: 93000, errmsg: 'invalid key' }); },
    sleep: async () => {},
  });
  assert.strictEqual(badKey.ok, false);
  assert.strictEqual(n, 1);

  n = 0;
  const limited = await sendAnnouncement(w, { title: 't' }, {
    fetchImpl: async () => { n++; return n === 1 ? res({ errcode: 45009 }) : res({ errcode: 0 }); },
    sleep: async () => {},
  });
  assert.strictEqual(limited.ok, true);
  assert.strictEqual(n, 2);
});

test('uploadFile 超限跳过、正常文件返回 media_id', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srvprice-rel-wc-'));
  const f = path.join(dir, 'a.zip');
  fs.writeFileSync(f, 'hello');
  const w = parseWebhook(WEBHOOK);

  const skipped = await uploadFile(w, f, { maxBytes: 2 });
  assert.strictEqual(skipped.skipped, 'too_large');

  let seen = null;
  const ok = await uploadFile(w, f, {
    fetchImpl: async (url, init) => { seen = init; return res({ errcode: 0, media_id: 'm1' }); },
  });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.mediaId, 'm1');
  assert.match(seen.headers['content-type'], /multipart\/form-data/);
  assert.ok(Buffer.from(seen.body).includes(Buffer.from('name="media"')));
});

test('notify 公告成功后发文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srvprice-rel-wc2-'));
  const f = path.join(dir, 'a.zip');
  fs.writeFileSync(f, 'hello');
  let sends = 0;
  const fetchImpl = async (url, init) => {
    const body = init.body instanceof Buffer ? init.body : JSON.parse(init.body);
    if (Buffer.isBuffer(body)) { assert.ok(body.includes(Buffer.from('name="media"'))); return res({ errcode: 0, media_id: 'm1' }); }
    sends++;
    if (body.msgtype === 'file') return res({ errcode: 0 });
    return res({ errcode: 0 });
  };
  const r = await notify({ webhook: WEBHOOK, info: { title: 't', version: '1' }, file: f, fetchImpl, sleep: async () => {} });
  assert.strictEqual(r.announcement.ok, true);
  assert.strictEqual(r.file.ok, true);
  assert.strictEqual(sends, 2);
});
