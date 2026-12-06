'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const fm = require('../lib/freemodel');

test('freemodel：base URL / 存储键 / 掩码', () => {
  assert.strictEqual(fm.BASE_URL, 'https://alli.website/v1');
  assert.strictEqual(fm.KEY_STORAGE, 'fm_portal_key');
  assert.strictEqual(fm.mask('sk-fm-1234567890abcdef'), 'sk-fm-****cdef');
  assert.strictEqual(fm.mask('short'), '****');
});

test('freemodel：代码与 flow 里不写死 sk-fm key', () => {
  const roots = [path.join(__dirname, '..', 'lib'), path.join(__dirname, '..', 'flows'), path.join(__dirname, '..', 'extension')];
  const bad = [];
  const walk = (p) => {
    for (const name of fs.readdirSync(p)) {
      const full = path.join(p, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) { walk(full); continue; }
      if (!/\.(js|json)$/.test(name)) continue;
      const t = fs.readFileSync(full, 'utf8');
      if (/sk-fm-[A-Za-z0-9]{8,}/.test(t)) bad.push(full);
    }
  };
  for (const r of roots) walk(r);
  assert.deepStrictEqual(bad, []);
});
