'use strict';

// 发布配置：release.json + 非密钥 env + CLI flags 合并。
// 密钥永远不进这里（vault 是唯一真源）。

const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  schema_version: 'release/v1',
  repo: '',
  repo_root: '.',
  workdir: '.',
  artifact: { path: '', name: '' },
  github: {
    tag_prefix: 'v',
    target: '',
    draft: false,
    prerelease: false,
    generate_release_notes: true,
  },
  npm: {
    enabled: true,
    package: '',
    workflow: '.github/workflows/release.yml',
    ref: 'main',
    dist_tag: 'latest',
    working_directory: '.',
    verify_timeout_sec: 600,
  },
  channels: {
    wecom: { enabled: true },
    feishu: { enabled: true, chat_id: '' },
  },
  oauth: {
    client_id: '',
    scopes: 'repo',
  },
  policy: {
    dry_run: true,
    require_approval: true,
    announce_on_partial: false,
    max_asset_bytes: 2147483648,        // 2 GiB（GitHub 单资产上限）
    wecom_file_max_bytes: 20971520,     // 20 MB
    feishu_file_max_bytes: 31457280,    // 30 MB（待实测）
  },
};

function isPlainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, ...layers) {
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  for (const layer of layers) {
    if (!isPlainObject(layer)) continue;
    for (const [k, v] of Object.entries(layer)) {
      if (v === undefined) continue;
      out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
    }
  }
  return out;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

function envOverrides(env = process.env) {
  const out = {};
  if (env.SRVPRICE_RELEASE_REPO) out.repo = env.SRVPRICE_RELEASE_REPO;
  if (env.SRVPRICE_RELEASE_ARTIFACT) out.artifact = Object.assign({}, out.artifact, { path: env.SRVPRICE_RELEASE_ARTIFACT });
  if (env.SRVPRICE_RELEASE_WORKDIR) out.workdir = env.SRVPRICE_RELEASE_WORKDIR;
  if (env.SRVPRICE_GITHUB_CLIENT_ID) out.oauth = Object.assign({}, out.oauth, { client_id: env.SRVPRICE_GITHUB_CLIENT_ID });
  return out;
}

function parseGithubRepo(url) {
  const s = String(url || '').trim();
  const m = s.match(/github\.com[/:]([^/]+)\/([^/#?]+?)(?:\.git)?(?:[#?].*)?$/i);
  return m ? `${m[1]}/${m[2]}` : '';
}

function packageInfo(workdir) {
  const file = path.join(workdir, 'package.json');
  const pkg = readJson(file);
  if (!pkg) return null;
  return {
    file,
    name: String(pkg.name || ''),
    version: String(pkg.version || ''),
    repository: typeof pkg.repository === 'string' ? pkg.repository : (pkg.repository && pkg.repository.url) || '',
  };
}

function findConfigFile(cwd, explicit) {
  if (explicit) return path.resolve(cwd, explicit);
  if (process.env.SRVPRICE_RELEASE_CONFIG) return path.resolve(process.env.SRVPRICE_RELEASE_CONFIG);
  return path.join(cwd, 'release.json');
}

function load(opts = {}) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const file = findConfigFile(cwd, opts.configPath);
  const fromFile = readJson(file) || {};
  const merged = deepMerge(DEFAULTS, fromFile, envOverrides(opts.env || process.env), opts.overrides || {});

  merged.repo_root = path.resolve(cwd, merged.repo_root || '.');
  merged.workdir = path.resolve(cwd, merged.workdir || '.');
  if (!merged.repo && !opts.overrides) {
    const info = packageInfo(merged.workdir);
    merged.repo = parseGithubRepo(info && info.repository) || merged.repo;
  }
  if (!merged.npm.package) {
    const info = packageInfo(merged.workdir);
    merged.npm.package = (info && info.name) || '';
  }
  merged.config_file = fs.existsSync(file) ? file : '';
  return merged;
}

function validateBasic(config) {
  const errors = [];
  if (!config.repo || !/^[^/\s]+\/[^/\s]+$/.test(String(config.repo))) errors.push('repo 必须是 owner/name');
  if (!config.artifact || !config.artifact.path) errors.push('artifact.path 未配置');
  if (!config.oauth || !config.oauth.client_id) errors.push('oauth.client_id 未配置（GitHub OAuth App，需启用 Device Flow）');
  if (config.npm && config.npm.enabled && !config.npm.package) errors.push('npm.package 未配置');
  return errors;
}

function artifactPath(config) {
  const p = String(config.artifact.path || '');
  if (!p) return '';
  return path.isAbsolute(p) ? p : path.resolve(config.workdir, p);
}

function artifactName(config, version) {
  const tmpl = String(config.artifact.name || '');
  const base = path.basename(artifactPath(config) || 'artifact');
  if (!tmpl) return base;
  return tmpl.replace(/\{version\}/g, version || '').replace(/[\\/:*?"<>|]/g, '_');
}

function tagFor(version, config) {
  const prefix = String((config.github && config.github.tag_prefix) || 'v');
  return `${prefix}${version}`;
}

function enabledChannels(config, only, skip) {
  const known = ['github', 'npm', 'wecom', 'feishu'];
  const parse = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (only && skip) throw new Error('--only 与 --skip 不能同时使用');
  let list;
  if (only) list = parse(only);
  else {
    list = known.filter((c) => {
      if (c === 'github') return true;
      if (c === 'npm') return !!(config.npm && config.npm.enabled);
      if (c === 'wecom') return !!(config.channels && config.channels.wecom && config.channels.wecom.enabled);
      if (c === 'feishu') return !!(config.channels && config.channels.feishu && config.channels.feishu.enabled);
      return false;
    });
    const skipList = parse(skip);
    list = list.filter((c) => !skipList.includes(c));
  }
  const unknown = list.filter((c) => !known.includes(c));
  if (unknown.length) throw new Error('未知发布通道：' + unknown.join(','));
  return list;
}

module.exports = {
  DEFAULTS,
  load,
  validateBasic,
  packageInfo,
  parseGithubRepo,
  artifactPath,
  artifactName,
  tagFor,
  enabledChannels,
  deepMerge,
  readJson,
};
