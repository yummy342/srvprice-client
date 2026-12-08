'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const chrome = require('../lib/chrome');

test('chromeArgs 用独立 profile + 远程调试，不再依赖 --load-extension', () => {
  const args = chrome.chromeArgs({ profileDir: 'C:/tmp/p', debugPort: 9222, url: 'about:blank' });
  assert.ok(args.some((a) => a.startsWith('--user-data-dir=')));
  assert.ok(args.includes('--remote-debugging-port=9222'));
  assert.ok(!args.some((a) => a.startsWith('--load-extension=')));
  assert.ok(!args.some((a) => a.startsWith('--disable-extensions-except=')));
  assert.strictEqual(args[args.length - 1], 'about:blank');
});

test('samePath 忽略尾部分隔符（Windows 还忽略大小写）', () => {
  const p = path.resolve(require('os').tmpdir(), 'ExtCase');
  assert.strictEqual(chrome.samePath(p, p + path.sep), true);
  assert.strictEqual(chrome.samePath(p, p + '-other'), false);
  assert.strictEqual(chrome.samePath('', p), false);
  if (process.platform === 'win32') {
    assert.strictEqual(chrome.samePath(p, p.toLowerCase()), true);
  }
});

test('findChrome 支持显式路径与环境变量', () => {
  const explicit = chrome.findChrome(process.execPath);
  // execPath 不是 chrome，但 existsSync 通过；只验证不会抛错
  assert.strictEqual(typeof explicit, 'string');
});
