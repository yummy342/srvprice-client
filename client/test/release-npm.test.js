'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const npmrel = require('../lib/release/npm');

const CONFIG = {
  repo: 'o/r',
  repo_root: fs.mkdtempSync(path.join(os.tmpdir(), 'srvprice-rel-npm-')),
  npm: { package: 'demo', workflow: '.github/workflows/release.yml', ref: 'main', dist_tag: 'latest', working_directory: 'client', verify_timeout_sec: 5 },
};

function res(status, body) {
  return { status, ok: status >= 200 && status < 300, headers: {}, text: async () => JSON.stringify(body) };
}

test('workflow 模板含 OIDC/无 token/正确工作目录', () => {
  const y = npmrel.workflowTemplate(CONFIG);
  assert.match(y, /id-token: write/);
  assert.match(y, /workflow_dispatch/);
  assert.match(y, /run-name: npm publish/);
  assert.match(y, /npm publish --access public --provenance/);
  assert.match(y, /working-directory: client/);
  assert.doesNotMatch(y, /NPM_TOKEN|NODE_AUTH_TOKEN/);
});

test('workflow 写入与漂移检查', () => {
  const file = npmrel.writeWorkflow(CONFIG);
  assert.ok(fs.existsSync(file));
  assert.strictEqual(npmrel.checkWorkflow(CONFIG).ok, true);
  fs.writeFileSync(file, 'name: changed\n');
  const chk = npmrel.checkWorkflow(CONFIG);
  assert.strictEqual(chk.ok, false);
  assert.match(chk.error, /不一致/);
});

test('registryVersion 404 → 200；verifyPublished 轮询成功', async () => {
  let n = 0;
  const fetchImpl = async () => (++n === 1 ? res(404, { error: 'not found' }) : res(200, { name: 'demo', version: '1.0.0', dist: { tarball: 't', integrity: 'i', attestations: {} } }));
  const first = await npmrel.registryVersion('demo', '1.0.0', { fetchImpl });
  assert.strictEqual(first.found, false);
  const v = await npmrel.verifyPublished(CONFIG, '1.0.0', { fetchImpl, sleep: async () => {}, pollMs: 1, timeoutMs: 50 });
  assert.strictEqual(v.ok, true);
  assert.strictEqual(v.tarball, 't');
  assert.strictEqual(v.attestations, true);
});

test('bootstrap 指引含 npm trust 且强调首次 2FA', () => {
  const text = npmrel.bootstrapText(CONFIG);
  assert.match(text, /npm trust github/);
  assert.match(text, /release\.yml/);
  assert.match(text, /2FA/);
});
