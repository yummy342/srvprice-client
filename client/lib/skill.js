'use strict';

// 把包内 skills/ 安装到 Claude Code 的 skills 目录。
//   --project：<cwd>/.claude/skills/<name>
//   默认：~/.claude/skills/<name>
// 技能：srv-publish（完整能力路由）+ srvc（一句话入口）+ srvprice-video（视频多账号发布）。

const fs = require('fs');
const os = require('os');
const path = require('path');

const SKILLS = ['srv-publish', 'srvc', 'srvprice-video'];

function packageVersion() {
  try { return require('../package.json').version; } catch (_) { return '0.0.0'; }
}

function sourceDir(name) {
  return path.join(__dirname, '..', 'skills', name || 'srv-publish');
}

function destDir(opts, name) {
  const project = opts && opts.project;
  const base = project ? path.join(process.cwd(), '.claude', 'skills')
    : path.join(os.homedir(), '.claude', 'skills');
  return path.join(base, name || 'srv-publish');
}

function installOne(name, opts) {
  const src = sourceDir(name);
  if (!fs.existsSync(path.join(src, 'SKILL.md'))) {
    return { ok: false, skill: name, error: `包内缺少 skills/${name}/SKILL.md` };
  }
  const dest = destDir(opts, name);
  const marker = path.join(dest, '.installed-from');
  let prev = '';
  try { prev = fs.readFileSync(marker, 'utf8').trim(); } catch (_) {}
  const version = packageVersion();
  if (fs.existsSync(dest) && prev && prev !== version && !(opts && opts.force)) {
    return {
      ok: false, skill: name, dest,
      error: `已安装的是 ${prev}，当前包是 ${version}；确认没有本地修改后加 --force`,
    };
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true, force: true });
  fs.writeFileSync(marker, version + '\n');
  return { ok: true, skill: name, dest, version };
}

function install(opts) {
  const results = SKILLS.map((name) => installOne(name, opts || {}));
  const main = results[0] || {};
  const failed = results.filter((r) => !r.ok);
  return {
    ok: failed.length === 0,
    dest: main.dest || destDir(opts, 'srv-publish'),
    version: packageVersion(),
    skills: results,
    error: failed.length ? failed.map((r) => `${r.skill}: ${r.error}`).join('; ') : undefined,
  };
}

function status(opts) {
  const out = {};
  for (const name of SKILLS) {
    const dest = destDir(opts, name);
    let installed = '';
    try { installed = fs.readFileSync(path.join(dest, '.installed-from'), 'utf8').trim(); } catch (_) {}
    out[name] = { installed: !!installed, version: installed || null, dest };
  }
  const main = out['srv-publish'];
  return { installed: main.installed, version: main.version, dest: main.dest, skills: out };
}

module.exports = { install, status, sourceDir, destDir, SKILLS };
