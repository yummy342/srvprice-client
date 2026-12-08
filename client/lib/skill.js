'use strict';

// 把包内 skills/srv-publish 安装到 Claude Code 的 skills 目录。
//   --project：<cwd>/.claude/skills/srv-publish
//   默认：~/.claude/skills/srv-publish

const fs = require('fs');
const os = require('os');
const path = require('path');

function packageVersion() {
  try { return require('../package.json').version; } catch (_) { return '0.0.0'; }
}

function sourceDir() {
  return path.join(__dirname, '..', 'skills', 'srv-publish');
}

function destDir({ project } = {}) {
  const base = project ? path.join(process.cwd(), '.claude', 'skills')
    : path.join(os.homedir(), '.claude', 'skills');
  return path.join(base, 'srv-publish');
}

function install({ project, force } = {}) {
  const src = sourceDir();
  if (!fs.existsSync(path.join(src, 'SKILL.md'))) {
    return { ok: false, error: '包内缺少 skills/srv-publish/SKILL.md' };
  }
  const dest = destDir({ project });
  const marker = path.join(dest, '.installed-from');
  let prev = '';
  try { prev = fs.readFileSync(marker, 'utf8').trim(); } catch (_) {}
  const version = packageVersion();
  if (fs.existsSync(dest) && prev && prev !== version && !force) {
    return {
      ok: false,
      error: `已安装的是 ${prev}，当前包是 ${version}；确认没有本地修改后加 --force`,
      dest,
    };
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true, force: true });
  fs.writeFileSync(marker, version + '\n');
  return { ok: true, dest, version };
}

function status({ project } = {}) {
  const dest = destDir({ project });
  let installed = '';
  try { installed = fs.readFileSync(path.join(dest, '.installed-from'), 'utf8').trim(); } catch (_) {}
  return { installed: !!installed, version: installed || null, dest };
}

module.exports = { install, status, sourceDir, destDir };
