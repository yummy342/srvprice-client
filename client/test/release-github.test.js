'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { ensureRelease, uploadAssets, sha256File, stripUploadUrl } = require('../lib/release/github');
const { ReleaseHttpError } = require('../lib/release/http');

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'srvprice-rel-gh-'));
}

test('ensureRelease 复用已存在的 tag', async () => {
  const client = {
    getReleaseByTag: async () => ({ id: 1, html_url: 'u' }),
    createRelease: async () => assert.fail('should not create'),
  };
  const r = await ensureRelease(client, 'o/r', { tag_name: 'v1' });
  assert.strictEqual(r.created, false);
  assert.strictEqual(r.release.id, 1);
});

test('ensureRelease 422 后回查复用', async () => {
  let calls = 0;
  const client = {
    getReleaseByTag: async () => (++calls === 1 ? null : { id: 2 }),
    createRelease: async () => { throw new ReleaseHttpError('HTTP 422', { status: 422 }); },
  };
  const r = await ensureRelease(client, 'o/r', { tag_name: 'v1' });
  assert.strictEqual(r.created, false);
  assert.strictEqual(r.release.id, 2);
});

test('uploadAssets 跳过同名同内容、拒绝冲突、支持替换与大小上限', async () => {
  const dir = tmpdir();
  const file = path.join(dir, 'a.zip');
  fs.writeFileSync(file, 'hello');
  const digest = crypto.createHash('sha256').update('hello').digest('hex');
  let uploaded = 0;
  let deleted = 0;
  const client = {
    listAssets: async () => ([{ id: 9, name: 'a.zip', size: 5, digest: 'sha256:' + digest, browser_download_url: 'u' }]),
    uploadAsset: async () => { uploaded++; return { json: { name: 'a.zip' } }; },
    deleteAsset: async () => { deleted++; },
  };
  const skipped = await uploadAssets({ client, repo: 'o/r', release: { id: 1, upload_url: 'https://uploads.github.com/x' }, files: [file], maxAssetBytes: 1e9 });
  assert.strictEqual(skipped[0].skipped, true);
  assert.strictEqual(uploaded, 0);

  fs.writeFileSync(file, 'changed');
  const conflict = await uploadAssets({ client, repo: 'o/r', release: { id: 1, upload_url: 'x' }, files: [file], maxAssetBytes: 1e9 });
  assert.strictEqual(conflict[0].ok, false);
  assert.match(conflict[0].error, /同名资产/);

  const replaced = await uploadAssets({ client, repo: 'o/r', release: { id: 1, upload_url: 'x' }, files: [file], maxAssetBytes: 1e9, replace: true });
  assert.strictEqual(replaced[0].ok, true);
  assert.strictEqual(deleted, 1);
  assert.strictEqual(uploaded, 1);

  const tooBig = await uploadAssets({ client, repo: 'o/r', release: { id: 1, upload_url: 'x' }, files: [file], maxAssetBytes: 1 });
  assert.strictEqual(tooBig[0].ok, false);
  assert.match(tooBig[0].error, /上限/);
});

test('sha256File / stripUploadUrl', async () => {
  const dir = tmpdir();
  const f = path.join(dir, 'b.txt');
  fs.writeFileSync(f, 'abc');
  assert.strictEqual(await sha256File(f), crypto.createHash('sha256').update('abc').digest('hex'));
  assert.strictEqual(stripUploadUrl('https://uploads.github.com/repos/o/r/releases/1/assets{?name,label}'), 'https://uploads.github.com/repos/o/r/releases/1/assets');
});
