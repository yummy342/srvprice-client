#!/usr/bin/env node
'use strict';

// 扩展 dist 补丁器。
//
// 背景：extension/dist/background/index.js 是 csdn-sync-extension 1.2.1 的预构建产物，
// 没有源码。npm 包里必须携带「已打补丁」的产物，setup 时对用户副本再校验一次。
//
// 设计约束：
//   - 白名单：只认识已知的 manifest 版本 + bundle SHA-256；未知版本 fail-closed。
//   - 幂等：打过补丁的副本用尾部 marker 识别，重复执行只校验不重写。
//   - 每个锚点必须唯一命中，否则整次失败（不写文件）。
//   - 不产生 .bak 文件（避免被打进 npm 包）。
//
// 用法：
//   node tools/patch-extension.js --check [--root <extension dir>]
//   node tools/patch-extension.js --write [--root <extension dir>]
//   node tools/patch-extension.js status  [--root <extension dir>]

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PATCH_ID = 2;
// 扩展 manifest 版本必须跟包版本一致（test/extension-patch 会校验），别再手写死版本。
const TARGET_VERSION = require('../package.json').version;
const MARKER = `/*srvprice-patch:${PATCH_ID}*/`;

// 已知输入（原始 csdn-sync-extension 1.2.1 产物）
const KNOWN_INPUTS = {
  '0.1.82': {
    sha256: 'b213761ee52d19ff4d1b06ce02a26a25bd8c9ffd717903f586dea9a28f893734',
  },
};

// 2026-12-28：同步助手腾讯云标签关键词表（Td）从 6 组扩到 15 组，srvprice 内容线能匹配到标签。
const TENCENT_TAGS_FROM = "Td=[{pattern:/\\b(aigc|ai|llm|gpt|chatgpt|codex|claude|agent|rag)\\b|人工智能|机器学习|深度学习|大模型/i,keyword:\"AIGC\"},{pattern:/\\bpython\\b/i,keyword:\"Python\"},{pattern:/\\b(java|spring)\\b/i,keyword:\"Java\"},{pattern:/\\b(typescript|javascript|react|vue)\\b|前端/i,keyword:\"JavaScript\"},{pattern:/\\b(kubernetes|k8s|docker|linux|devops|sre)\\b|运维/i,keyword:\"运维\"},{pattern:/\\b(mysql|redis|sql|mongodb)\\b|数据库/i,keyword:\"数据库\"}];";
const TENCENT_TAGS_TO = "Td=[{pattern:/\\b(aigc|ai|llm|gpt|chatgpt|codex|claude|agent|rag)\\b|人工智能|机器学习|深度学习|大模型/i,keyword:\"AIGC\"},{pattern:/\\bpython\\b/i,keyword:\"Python\"},{pattern:/\\b(java|spring)\\b/i,keyword:\"Java\"},{pattern:/\\b(typescript|javascript|react|vue)\\b|前端/i,keyword:\"JavaScript\"},{pattern:/\\b(kubernetes|k8s|docker|linux|devops|sre)\\b|运维/i,keyword:\"运维\"},{pattern:/\\b(mysql|redis|sql|mongodb)\\b|数据库/i,keyword:\"数据库\"},{pattern:/云服务器|轻量应用服务器|独立服务器|服务器/i,keyword:\"云服务器\"},{pattern:/域名|域名注册|域名解析|CNAME|NS记录/i,keyword:\"域名\"},{pattern:/\\bDNS\\b|DNSPod|MX记录|TXT记录|SPF|DKIM/i,keyword:\"DNS\"},{pattern:/\\bSSL\\b|TLS|HTTPS|SSL证书|证书/i,keyword:\"SSL\"},{pattern:/建站|建小站|模板库|模板/i,keyword:\"建站\"},{pattern:/网站|独立站|站点/i,keyword:\"网站\"},{pattern:/ICP备案|备案/i,keyword:\"ICP备案\"},{pattern:/云计算|云主机|云产品/i,keyword:\"云计算\"},{pattern:/\\bHTTPS\\b/i,keyword:\"HTTPS\"}];";

const PATCHES = [
  {
    id: 'publish-draft-false',
    from: 'draft:!0,source:"mcp"',
    to: 'draft:!1,source:"mcp"',
    // 打完后这个串必须消失
    expect_old_absent: true,
  },
  {
    id: 'work-tab-fallback',
    from: 'await ee.tabs.query({active:!0,currentWindow:!0})',
    to:
      '(await (async()=>{const a=await ee.tabs.query({active:!0,currentWindow:!0});' +
      'if(a[0]&&a[0].id&&/^https?:/i.test(a[0].url||""))return a;' +
      'const b=await ee.tabs.query({active:!0,lastFocusedWindow:!0});' +
      'if(b[0]&&b[0].id&&/^https?:/i.test(b[0].url||""))return b;' +
      'const c=await ee.tabs.query({});' +
      'return c.filter(t=>t&&t.id&&/^https?:/i.test(t.url||"")).slice(0,1)})())',
  },
  {
    id: 'inject-content-script',
    from:
      'const i=await Promise.race([ee.tabs.sendMessage(s.id,{type:"MCP_PREPROCESS_ARTICLE"',
    to:
      'await ee.scripting.executeScript({target:{tabId:s.id},' +
      'files:["dist/contentScripts/index.global.js"]}).catch(()=>{});' +
      'const i=await Promise.race([ee.tabs.sendMessage(s.id,{type:"MCP_PREPROCESS_ARTICLE"',
  },
  {
    id: 'expose-publish',
    from: 'supports:s.supports.filter(n=>n!=="publish"&&n!=="schedule")',
    to: 'supports:s.supports',
  },
  {
    id: 'tencent-tags',
    from: TENCENT_TAGS_FROM,
    to: TENCENT_TAGS_TO,
    expect_old_absent: true,
  },
];

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

function resolveRoot() {
  const root = arg('--root', '');
  if (root) return path.resolve(root);
  return path.join(__dirname, '..', 'extension');
}

function readManifest(root) {
  const p = path.join(root, 'manifest.json');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function bundlePath(root) {
  return path.join(root, 'dist', 'background', 'index.js');
}

function count(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function verifyPatched(text) {
  // marker 存在 + 五个后置条件都成立
  const checks = [];
  checks.push({ id: 'marker', ok: text.includes(MARKER) });
  checks.push({
    id: 'publish-draft-false',
    ok: text.includes('draft:!1,source:"mcp"') && !text.includes('draft:!0,source:"mcp"'),
  });
  checks.push({
    id: 'work-tab-fallback',
    ok: count(text, 'await ee.tabs.query({active:!0,currentWindow:!0})') >= 1
      && text.includes('lastFocusedWindow:!0'),
  });
  checks.push({
    id: 'inject-content-script',
    ok: text.includes('executeScript({target:{tabId:s.id},files:["dist/contentScripts/index.global.js"]})'),
  });
  checks.push({
    id: 'expose-publish',
    ok: text.includes('supports:s.supports,') || text.includes('supports:s.supports})'),
  });
  checks.push({ id: 'tencent-tags', ok: text.includes(TENCENT_TAGS_TO) });
  return { ok: checks.every((c) => c.ok), checks };
}

function patchText(text) {
  if (text.includes(MARKER)) {
    const v = verifyPatched(text);
    if (!v.ok) throw new Error('补丁 marker 存在但后置条件不满足：' +
      JSON.stringify(v.checks.filter((c) => !c.ok)));
    return { text, changed: false, applied: [] };
  }
  let out = text;
  const applied = [];
  for (const p of PATCHES) {
    const n = count(out, p.from);
    if (n !== 1) {
      throw new Error(`锚点命中次数异常（${p.id}: ${n}）。扩展版本可能已变化，拒绝打补丁。`);
    }
    out = out.replace(p.from, p.to);
    applied.push(p.id);
    if (p.expect_old_absent && out.includes(p.from)) {
      throw new Error(`补丁 ${p.id} 替换后仍残留原串`);
    }
  }
  out = out.trimEnd() + '\n' + MARKER + '\n';
  return { text: out, changed: true, applied };
}

function main() {
  const mode = process.argv.includes('--write') ? 'write'
    : process.argv.includes('--check') ? 'check'
      : 'status';
  const root = resolveRoot();
  const manifest = readManifest(root);
  const bp = bundlePath(root);
  const buf = fs.readFileSync(bp);
  const hash = sha256(buf);
  const text = buf.toString('utf8');

  const alreadyPatched = text.includes(MARKER);
  const known = KNOWN_INPUTS[manifest.version];

  if (!alreadyPatched) {
    if (!known) {
      console.error(JSON.stringify({
        ok: false,
        error: `未知扩展版本 ${manifest.version}；先人工核对补丁锚点，再把它加入 KNOWN_INPUTS`,
        root,
      }));
      process.exit(1);
    }
    if (known.sha256 !== hash) {
      console.error(JSON.stringify({
        ok: false,
        error: `扩展版本 ${manifest.version} 的 bundle 哈希不匹配（期望 ${known.sha256}，实际 ${hash}）。拒绝打补丁。`,
        root,
      }));
      process.exit(1);
    }
  } else {
    const v = verifyPatched(text);
    if (!v.ok) {
      console.error(JSON.stringify({ ok: false, error: '已标记补丁但校验失败', checks: v.checks, root }));
      process.exit(1);
    }
  }

  if (mode === 'check') {
    console.log(JSON.stringify({
      ok: true,
      mode,
      root,
      version: manifest.version,
      sha256: hash,
      patched: alreadyPatched,
    }, null, 2));
    return;
  }
  if (mode === 'status') {
    console.log(JSON.stringify({
      root,
      version: manifest.version,
      sha256: hash,
      patched: alreadyPatched,
      patch_id: alreadyPatched ? PATCH_ID : null,
      known_input: known ? manifest.version : null,
    }, null, 2));
    return;
  }

  // write
  const r = patchText(text);
  if (r.changed) {
    fs.writeFileSync(bp, r.text);
    const nm = Object.assign({}, manifest, { version: TARGET_VERSION });
    fs.writeFileSync(path.join(root, 'manifest.json'),
      JSON.stringify(nm, null, 2) + '\n');
    fs.writeFileSync(path.join(root, 'srvprice-patch.json'),
      JSON.stringify({
        patch_id: PATCH_ID,
        original_version: manifest.version,
        original_sha256: hash,
        output_version: TARGET_VERSION,
        patches: r.applied,
      }, null, 2) + '\n');
  }
  const after = sha256(fs.readFileSync(bp));
  const finalManifest = readManifest(root);
  console.log(JSON.stringify({
    ok: true,
    mode,
    root,
    changed: r.changed,
    applied: r.applied,
    original_version: r.changed ? manifest.version : (finalManifest.version),
    version: finalManifest.version,
    sha256_before: hash,
    sha256_after: after,
  }, null, 2));
}

try {
  main();
} catch (e) {
  console.error(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
  process.exit(1);
}
