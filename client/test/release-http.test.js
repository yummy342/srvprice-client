'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { requestJson, requestMultipart, inferContentType, ReleaseHttpError } = require('../lib/release/http');

function res(status, body, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

test('requestJson 对 5xx 重试后成功', async () => {
  let n = 0;
  const fetchImpl = async () => (++n === 1 ? res(500, { error: 'boom' }) : res(200, { ok: true }));
  const r = await requestJson('https://example.test/x', { fetchImpl, sleep: async () => {} });
  assert.strictEqual(n, 2);
  assert.deepStrictEqual(r.json, { ok: true });
});

test('requestJson 对 4xx 不重试并抛 ReleaseHttpError', async () => {
  let n = 0;
  const fetchImpl = async () => { n++; return res(401, { error: 'no' }); };
  await assert.rejects(
    () => requestJson('https://example.test/x', { fetchImpl, sleep: async () => {} }),
    (e) => e instanceof ReleaseHttpError && e.status === 401 && e.retryable === false
  );
  assert.strictEqual(n, 1);
});

test('allowHttpError 返回非 2xx 结果而不抛', async () => {
  const fetchImpl = async () => res(404, { message: 'missing' });
  const r = await requestJson('https://example.test/x', { fetchImpl, allowHttpError: true });
  assert.strictEqual(r.status, 404);
  assert.strictEqual(r.json.message, 'missing');
});

test('requestMultipart 组包包含字段与文件字节', async () => {
  let seen = null;
  const fetchImpl = async (url, init) => { seen = init; return res(200, { errcode: 0 }); };
  await requestMultipart('https://example.test/upload', { a: '1' }, {
    field: 'media', filename: 'x.zip', contentType: 'application/zip', data: Buffer.from('hello'),
  }, { fetchImpl, boundary: 'BOUND' });
  assert.match(seen.headers['content-type'], /boundary=BOUND/);
  const body = Buffer.from(seen.body);
  assert.ok(body.includes(Buffer.from('name="a"')));
  assert.ok(body.includes(Buffer.from('name="media"; filename="x.zip"')));
  assert.ok(body.includes(Buffer.from('hello')));
});

test('inferContentType 按扩展名推断', () => {
  assert.strictEqual(inferContentType('a.zip'), 'application/zip');
  assert.strictEqual(inferContentType('a.tgz'), 'application/gzip');
  assert.strictEqual(inferContentType('a.exe'), 'application/vnd.microsoft.portable-executable');
  assert.strictEqual(inferContentType('a.unknown'), 'application/octet-stream');
});
