'use strict';

// 模板包（pipelines/templates/<id>.json）：每套模板的锁版本 / 锁命令 / 初始化 / 断网 / 外网依赖 / 内存 / 证据清单。
// 对照《建小站统一稿 2026-12-28》§三 模板包验收清单；runner 在 runTask 里按 templateId 合并覆盖管线默认。

const fs = require('fs');
const path = require('path');

// 模板包在包根 jxz-pipelines/templates/（不在 npm 发布内容里；同 runner 的 PIPELINE_DIR）
const DIR = path.join(__dirname, '..', '..', 'jxz-pipelines', 'templates');
const CHECKLIST_KEYS = ['lock_version', 'lock_command', 'offline_build', 'init_own',
  'memory_locked', 'external_deps', 'real_install', 'card_claims'];
// 静态栈里要求模板包写 commands.build 的那几种（与 runner 的构建分支对应）
const BUILD_STACKS = ['astro', 'hugo', 'jekyll', 'nuxt', 'next'];

function dirs(config) {
  const out = [];
  if (config && config.pipelines_dir) out.push(path.join(path.resolve(String(config.pipelines_dir)), 'templates'));
  if (process.env.JXZ_PIPELINES_DIR) out.push(path.join(path.resolve(process.env.JXZ_PIPELINES_DIR), 'templates'));
  out.push(DIR);
  return out;
}

function list(dir) {
  const root = dir || DIR;
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).filter((f) => f.endsWith('.json')).sort();
}

function load(templateId, config) {
  const id = String(templateId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) return { pkg: null, errors: [], file: null };
  for (const d of dirs(config)) {
    const file = path.join(d, id + '.json');
    if (!fs.existsSync(file)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { pkg, errors: validate(pkg, id), file };
    } catch (e) {
      return { pkg: null, errors: ['模板包解析失败：' + e.message], file };
    }
  }
  return { pkg: null, errors: [], file: null };
}

function validate(pkg, expectId) {
  const errors = [];
  if (!pkg || typeof pkg !== 'object') return ['模板包必须是对象'];
  if (pkg.schema !== 1) errors.push('schema 必须为 1');
  if (!pkg.template_id) errors.push('缺 template_id');
  if (expectId && pkg.template_id !== expectId) errors.push('template_id 与文件名不一致');
  for (const k of ['name', 'pipeline_ref', 'kind', 'stack']) if (!pkg[k]) errors.push('缺 ' + k);
  if (!pkg.evidence || !pkg.evidence.ref) errors.push('缺 evidence.ref');
  if (!pkg.checklist || typeof pkg.checklist !== 'object') errors.push('缺 checklist');
  else {
    for (const k of CHECKLIST_KEYS) {
      if (!(k in pkg.checklist)) errors.push('checklist 缺 ' + k);
      else if (![true, false, null].includes(pkg.checklist[k])) errors.push('checklist.' + k + ' 只能是 true/false/null');
    }
  }
  const c = pkg.commands || {};
  if (pkg.kind === 'static' && BUILD_STACKS.includes(pkg.stack) && !Array.isArray(c.build)) {
    errors.push('static ' + pkg.stack + ' 模板包必须给 commands.build 数组');
  }
  if (pkg.kind === 'checkout') {
    if (!pkg.memory || Number(pkg.memory.wp_cli_php_mb) < 512 || Number(pkg.memory.wp_memory_limit_mb) < 512) {
      errors.push('WordPress 模板包必须写死内存 ≥512MB（wp_cli_php_mb / wp_memory_limit_mb）');
    }
  }
  return errors;
}

// 把模板包合并进管线定义（不修改入参，返回新对象）。只覆盖有把握的字段：
// pins / build.install / build.build / build.out_dir / build.pre_build_remove / build.post_build。
function apply(def, pkg) {
  if (!pkg) return def;
  const out = Object.assign({}, def);
  out.pins = Object.assign({}, def.pins || {}, pkg.pins || {});
  const b = Object.assign({}, def.build || {});
  const c = pkg.commands || {};
  if (Array.isArray(c.install_pre) && c.install_pre.length) b.install_pre = c.install_pre.slice();
  if (Array.isArray(c.install)) b.install = c.install.slice();
  if (Array.isArray(c.build)) b.build = c.build.slice();
  if (c.out_dir) b.out_dir = c.out_dir;
  if (Array.isArray(c.pre_build_remove) && c.pre_build_remove.length) b.pre_build_remove = c.pre_build_remove.slice();
  if (Array.isArray(c.post_build) && c.post_build.length) b.post_build = c.post_build.slice();
  out.build = b;
  out.template_package = {
    template_id: pkg.template_id,
    commit: (pkg.upstream && pkg.upstream.commit) || null,
    evidence_ref: (pkg.evidence && pkg.evidence.ref) || null,
    status: pkg.status || 'draft',
  };
  out.template_package_full = pkg;   // 给 runner 做 patch_ops/init_ops（不进证据序列化）
  return out;
}


// ---------- 模板包补丁 / 初始化（可复现地改构建副本，不改用户源目录） ----------
const ASSETS = path.join(DIR, 'assets');

function renderVars(str, vars) {
  return String(str).replace(/\{\{(\w+)\}\}/g, (m, k) => ((vars && vars[k] != null && vars[k] !== '') ? String(vars[k]) : m));
}

// ops: [{op:'remove',paths:[...]}, {op:'copy_asset',from,to}, {op:'write_asset',from,to,skip_if_exists},
//       {op:'replace',file,find,replace,count?,optional?}, {op:'regex_replace',files:[...],pattern,replace}]
// 返回 {applied:[...], missing:[...], errors:[...]}；文件缺失/锚点找不到不抛错，记入 missing 供证据展示。
function applyOps(root, ops, vars) {
  const res = { applied: [], missing: [], errors: [] };
  const rootAbs = path.resolve(root);
  const safeJoin = (rel) => {
    const p = path.resolve(rootAbs, String(rel));
    if (p !== rootAbs && !p.startsWith(rootAbs + path.sep)) throw new Error('越出模板目录：' + rel);
    return p;
  };
  for (const o of (Array.isArray(ops) ? ops : [])) {
    if (!o || !o.op) continue;
    try {
      if (o.op === 'remove') {
        for (const rel of (o.paths || [])) {
          const p = safeJoin(rel);
          if (fs.existsSync(p)) { fs.rmSync(p, { force: true }); res.applied.push('remove:' + rel); }
          else res.missing.push('remove:' + rel);
        }
      } else if (o.op === 'copy_asset' || o.op === 'write_asset') {
        const src = path.join(ASSETS, String(o.from || ''));
        const dst = safeJoin(renderVars(o.to, vars));
        if (!fs.existsSync(src)) { res.missing.push(o.op + ':' + o.from); continue; }
        if (o.op === 'write_asset' && o.skip_if_exists && fs.existsSync(dst)) { res.applied.push('keep:' + o.to); continue; }
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        if (/\.(tmpl|txt|md|toml|ya?ml|json|astro|ts|mjs|js)$/i.test(String(o.to))) {
          fs.writeFileSync(dst, renderVars(fs.readFileSync(src, 'utf8'), vars), 'utf8');
        } else {
          fs.copyFileSync(src, dst);
        }
        res.applied.push(o.op + ':' + o.to);
      } else if (o.op === 'replace') {
        const p = safeJoin(o.file);
        if (!fs.existsSync(p)) { res.missing.push('replace:' + o.file); continue; }
        const s = fs.readFileSync(p, 'utf8');
        const from = renderVars(o.find, vars);
        if (!s.includes(from)) {
          if (o.optional) { res.missing.push('optional:' + o.file); continue; }
          res.missing.push('replace:' + o.file);
          continue;
        }
        const to = renderVars(o.replace != null ? o.replace : '', vars);
        // 用函数形式替换：replace 的字符串形式会把 to 里的 $&/$' 当模式展开
        const next = o.count === 0 ? s.split(from).join(to) : s.replace(from, () => to);
        fs.writeFileSync(p, next, 'utf8');
        res.applied.push('replace:' + o.file);
      } else if (o.op === 'regex_replace') {
        const re = new RegExp(o.pattern, o.flags || 'g');
        let n = 0;
        for (const rel of (o.files || [])) {
          const p = safeJoin(rel);
          if (!fs.existsSync(p)) { res.missing.push('regex_replace:' + rel); continue; }
          const s = fs.readFileSync(p, 'utf8');
          const next = s.replace(re, renderVars(o.replace, vars));
          if (next !== s) { fs.writeFileSync(p, next, 'utf8'); n += 1; }
        }
        res.applied.push('regex_replace:' + n);
      }
    } catch (e) {
      res.errors.push((o.op || '?') + ': ' + (e && e.message || e));
    }
  }
  return res;
}

function applyPatches(buildDir, pkg, vars) {
  if (!pkg || !pkg.commands || !Array.isArray(pkg.commands.patch_ops)) return { applied: [], missing: [], errors: [] };
  return applyOps(buildDir, pkg.commands.patch_ops, vars);
}

function applyInit(buildDir, pkg, vars) {
  if (!pkg || !pkg.init || !Array.isArray(pkg.init.ops)) return { applied: [], missing: [], errors: [] };
  return applyOps(buildDir, pkg.init.ops, vars);
}

module.exports = { DIR, ASSETS, CHECKLIST_KEYS, BUILD_STACKS, list, load, validate, apply, applyOps, applyPatches, applyInit, renderVars };
