'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const skill = require('../lib/skill');

test('skill install 到项目目录并写版本标记', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spc-skill-'));
  const prev = process.cwd();
  process.chdir(dir);
  try {
    const r = skill.install({ project: true });
    assert.strictEqual(r.ok, true);
    const dest = path.join(dir, '.claude', 'skills', 'srv-publish');
    assert.ok(fs.existsSync(path.join(dest, 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(dest, 'references', 'failure-playbook.md')));
    // 一句话入口技能也要装
    const srvDest = path.join(dir, '.claude', 'skills', 'srvc');
    assert.ok(fs.existsSync(path.join(srvDest, 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(srvDest, '.installed-from')));
    const marker = fs.readFileSync(path.join(dest, '.installed-from'), 'utf8').trim();
    assert.strictEqual(marker, require('../package.json').version);
    const st = skill.status({ project: true });
    assert.strictEqual(st.installed, true);
  } finally {
    process.chdir(prev);
  }
});

test('user skill 安装路径在 ~/.claude/skills/srv-publish', () => {
  const dest = skill.destDir({});
  assert.ok(dest.endsWith(path.join('.claude', 'skills', 'srv-publish')));
});
