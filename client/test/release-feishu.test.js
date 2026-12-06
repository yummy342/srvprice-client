'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createClient, buildCard, uuidFor, notify, clearTokenCache } = require('../lib/release/feishu');

function res(body) {
  return { status: 200, ok: true, headers: {}, text: async () => JSON.stringify(body) };
}
const APP = { appId: 'cli_x', appSecret: 'sec' };

test('buildCard 含标题与链接；uuid ≤ 50', () => {
  const card = buildCard({
    title: 'demo', version: '1.2.3', prerelease: true,
    lines: ['修复 A'],
    releaseUrl: 'https://github.com/o/r/releases/tag/v1.2.3',
    npmUrl: 'https://www.npmjs.com/package/demo/v/1.2.3',
    artifactName: 'demo.zip', artifactBytes: 1048576, artifactSha256: 'abcdef123456',
  });
  assert.strictEqual(card.schema, '2.0');
  assert.match(card.header.title.content, /demo 1\.2\.3/);
  assert.strictEqual(card.header.template, 'orange');
  const json = JSON.stringify(card);
  assert.match(json, /GitHub Release/);
  assert.ok(uuidFor('seed', 'card').length <= 50);
});

test('tenant_access_token 缓存复用', async () => {
  clearTokenCache();
  let tokenCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('tenant_access_token')) { tokenCalls++; return res({ code: 0, tenant_access_token: 't1', expire: 7200 }); }
    if (url.includes('/im/v1/chats')) return res({ code: 0, data: { items: [{ chat_id: 'oc_1', name: '发布群' }] } });
    return res({ code: 0, data: {} });
  };
  const c = createClient({ ...APP, fetchImpl, now: () => 1000 });
  const r1 = await c.listChats('');
  const r2 = await c.listChats('');
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.chats[0].chat_id, 'oc_1');
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(tokenCalls, 1);
});

test('token 失效清缓存重试一次', async () => {
  clearTokenCache();
  let tokenCalls = 0;
  let msgCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('tenant_access_token')) { tokenCalls++; return res({ code: 0, tenant_access_token: 't' + tokenCalls, expire: 7200 }); }
    if (url.includes('/im/v1/messages')) {
      msgCalls++;
      return msgCalls === 1 ? res({ code: 99991663, msg: 'token invalid' }) : res({ code: 0, data: { message_id: 'm1' } });
    }
    return res({ code: 0, data: {} });
  };
  const c = createClient({ ...APP, fetchImpl, now: () => 1000 });
  const r = await c.sendCard('oc_1', buildCard({ title: 't' }), 'u1');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(tokenCalls, 2);
  assert.strictEqual(msgCalls, 2);
});

test('uploadFile 超限跳过、正常文件返回 file_key', async () => {
  clearTokenCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srvprice-rel-fs-'));
  const f = path.join(dir, 'a.zip');
  fs.writeFileSync(f, 'hello');
  let seen = null;
  const fetchImpl = async (url, init) => {
    if (url.includes('tenant_access_token')) return res({ code: 0, tenant_access_token: 't', expire: 7200 });
    if (url.includes('/im/v1/files')) { seen = init; return res({ code: 0, data: { file_key: 'fk1' } }); }
    return res({ code: 0, data: {} });
  };
  const c = createClient({ ...APP, fetchImpl, now: () => 1000 });
  const skipped = await c.uploadFile(f, { maxBytes: 2 });
  assert.strictEqual(skipped.skipped, 'too_large');
  const up = await c.uploadFile(f, { maxBytes: 1e6 });
  assert.strictEqual(up.ok, true);
  assert.strictEqual(up.fileKey, 'fk1');
  assert.ok(Buffer.from(seen.body).includes(Buffer.from('name="file"')));
});

test('notify 发卡片与文件', async () => {
  clearTokenCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srvprice-rel-fs2-'));
  const f = path.join(dir, 'a.zip');
  fs.writeFileSync(f, 'hello');
  const sent = [];
  const fetchImpl = async (url, init) => {
    if (url.includes('tenant_access_token')) return res({ code: 0, tenant_access_token: 't', expire: 7200 });
    if (url.includes('/im/v1/files')) return res({ code: 0, data: { file_key: 'fk1' } });
    if (url.includes('/im/v1/messages')) { sent.push(JSON.parse(init.body)); return res({ code: 0, data: { message_id: 'm' + sent.length } }); }
    return res({ code: 0, data: {} });
  };
  const r = await notify({ ...APP, chatId: 'oc_1', info: { title: 't', version: '1' }, file: f, fetchImpl, uuidSeed: 'k1' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.card.ok, true);
  assert.strictEqual(r.file.ok, true);
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(sent[0].msg_type, 'interactive');
  assert.strictEqual(sent[1].msg_type, 'file');
  assert.ok(sent[0].uuid && sent[0].uuid.length <= 50);
});
