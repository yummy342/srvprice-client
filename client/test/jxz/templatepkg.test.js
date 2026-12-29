'use strict';

// 模板包清单校验（对照《建小站统一稿 2026-12-28》§三 验收清单）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const tp = require('../../lib/jxz/templatepkg');

const IDS = ['astra', 'kadence', 'blocksy', 'botiga', 'screwfast', 'astrowind', 'launch-ui',
  'astropaper', 'hugo-papermod', 'hugo-fixit', 'jekyll-chirpy', 'starlight', 'hugo-hextra',
  'just-the-docs', 'halo', 'typecho', 'nuxt-ui', 'nextchat'];

test('模板包：18 套清单齐全且全部通过字段校验', () => {
  const files = tp.list();
  assert.equal(files.length, 18, '应有 18 个模板包，实际 ' + files.length);
  for (const id of IDS) {
    const r = tp.load(id, {});
    assert.ok(r.pkg, '缺模板包：' + id);
    assert.deepEqual(r.errors, [], id + ' 校验失败：' + JSON.stringify(r.errors));
    for (const k of tp.CHECKLIST_KEYS) assert.ok(k in r.pkg.checklist, id + ' checklist 缺 ' + k);
  }
});

test('Batch1 静态 5 套：锁版本/锁命令/初始化/外网依赖都写进包', () => {
  const papermod = tp.load('hugo-papermod', {}).pkg;
  assert.equal(papermod.pins.hugo, '0.166.0');
  assert.equal(papermod.init.language, 'full_language_block');

  const starlight = tp.load('starlight', {}).pkg;
  assert.equal(starlight.init.site_url, true, 'Starlight 初始化必须写站点域名（否则 sitemap 被跳过）');

  const ap = tp.load('astropaper', {}).pkg;
  assert.equal(ap.pins.node, '22.23.4');
  assert.ok(ap.commands.pre_build_remove.includes('src/pages/og.png.ts'), 'AstroPaper 要去掉依赖 Google 字体的 og 路由');

  const aw = tp.load('astrowind', {}).pkg;
  assert.ok(aw.runtime_external.length >= 1, 'AstroWind 外网字体依赖要单列');

  const sf = tp.load('screwfast', {}).pkg;
  assert.ok(!sf.commands.build.join(' ').includes('check'), 'ScrewFast 锁命令要跳过 astro check');
  assert.ok(Array.isArray(sf.commands.post_build) && sf.commands.post_build[0] === 'node', 'ScrewFast 要跑 process-html');
  assert.equal(sf.pins.package_manager, 'pnpm@12.9.1');
});

test('WordPress 4 套：内存写死 ≥512MB', () => {
  for (const id of ['astra', 'kadence', 'blocksy', 'botiga']) {
    const pkg = tp.load(id, {}).pkg;
    assert.equal(pkg.kind, 'checkout');
    assert.ok(pkg.memory && pkg.memory.wp_cli_php_mb >= 512 && pkg.memory.wp_memory_limit_mb >= 512, id + ' 内存要写死 512');
  }
});

test('apply：模板包覆盖管线 build 字段（pre_build_remove / post_build / 命令）', () => {
  const def = { ref: 'static_astro_v1', stack: 'astro', kind: 'static', pins: { node: '22' },
    build: { install: ['npm', 'ci'], build: ['npm', 'run', 'build'], out_dir: 'dist' } };
  const out = tp.apply(def, tp.load('astropaper', {}).pkg);
  assert.deepEqual(out.build.install, ['pnpm', 'install', '--frozen-lockfile']);
  assert.deepEqual(out.build.build, ['pnpm', 'exec', 'astro', 'build']);
  assert.deepEqual(out.build.pre_build_remove, ['src/pages/og.png.ts', 'src/pages/posts/[...slug]/index.png.ts']);
  assert.equal(out.template_package.template_id, 'astropaper');

  const sf = tp.apply(def, tp.load('screwfast', {}).pkg);
  assert.deepEqual(sf.build.post_build, ['node', 'process-html.mjs']);
});

test('未知 template_id：load 返回空不抛错', () => {
  const r = tp.load('no-such-template', {});
  assert.equal(r.pkg, null);
  assert.deepEqual(r.errors, []);
});

test('18 套模板的 pipeline_ref 都有对应 pipelines/<ref>.json 固定管路定义（T4/T5 补齐后不留缺口）', () => {
  const pdir = path.join(__dirname, '..', '..', 'jxz-pipelines');
  for (const id of IDS) {
    const pkg = tp.load(id, {}).pkg;
    const file = path.join(pdir, pkg.pipeline_ref + '.json');
    assert.ok(fs.existsSync(file), id + ' 的管线 ' + pkg.pipeline_ref + '.json 不存在');
    const def = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(def.ref, pkg.pipeline_ref, id + ' 管线 ref 不一致');
  }
});

test('WP 部署脚本写死 WP_MEMORY_LIMIT 512M（验收清单第 5 条）', () => {
  const sh = fs.readFileSync(path.join(__dirname, '..', '..', 'jxz-pipelines', 'scripts', 'wp_woocommerce_v1_deploy.sh'), 'utf8');
  assert.ok(sh.includes('php -d memory_limit=512M'), 'CLI 统一 512M');
  assert.ok(sh.includes('wpj config set WP_MEMORY_LIMIT 512M'), 'WP_MEMORY_LIMIT 写死 512M');
  assert.ok(!sh.includes('WP_MEMORY_LIMIT 256M'), '不得回退 256M');
});

test('5 条新管线 JSON 定义与模板包口径一致（stack / out_dir / 构建或冒烟命令）', () => {
  const pdir = path.join(__dirname, '..', '..', 'jxz-pipelines');
  const readDef = (ref) => JSON.parse(fs.readFileSync(path.join(pdir, ref + '.json'), 'utf8'));
  // 静态构建栈：模板包 commands.out_dir 必须和管线默认一致（管线 JSON 写错 out_dir 会当场发现）
  const staticPairs = [
    ['jekyll-chirpy', 'static_jekyll_preexist_ruby_v1'],
    ['just-the-docs', 'static_jekyll_preexist_ruby_v1'],
    ['nuxt-ui', 'nuxt_node_v1'],
    ['launch-ui', 'next_node_v1'],
  ];
  for (const [id, ref] of staticPairs) {
    const pkg = tp.load(id, {}).pkg;
    const def = readDef(ref);
    assert.equal(def.kind, 'static', ref);
    assert.equal(def.stack, pkg.stack, id + ' stack 与管线不一致');
    assert.equal(def.build.out_dir, pkg.commands.out_dir, id + ' out_dir 与管线不一致');
    assert.ok(Array.isArray(def.build.build) && def.build.build.length, ref + ' 缺默认 build 命令');
  }
  // jekyll：install_pre 是命令数组的数组，且 bundle install 在 install
  const jk = readDef('static_jekyll_preexist_ruby_v1');
  assert.ok(Array.isArray(jk.build.install_pre) && Array.isArray(jk.build.install_pre[0]), 'jekyll install_pre 应是命令数组的数组');
  assert.deepEqual(jk.build.install, ['bundle', 'install']);
  assert.equal(jk.pins.ruby, '3.3');
  // php_sqlite：service 冒烟 + 扩展 pin
  const ph = readDef('php_sqlite_v1');
  assert.equal(ph.service.health_path, '/install.php');
  assert.ok(ph.pins.extensions.includes('pdo_sqlite'));
  // halo：官方镜像 docker run 冒烟 + 不要求源目录
  const halo = readDef('halo_docker_v1');
  assert.equal(halo.source_required, false);
  assert.equal(halo.build.build[0], 'docker');
  assert.equal(halo.service.health_path, '/console/setup');
  assert.equal(halo.pins.image, 'halohub/halo:2.27');
  // nextchat 用的 next_node_v1 默认仍是 npm 构建（nextchat 模板包 commands.build 覆盖成 docker run）
  const nc = tp.load('nextchat', {}).pkg;
  assert.equal(nc.pipeline_ref, 'next_node_v1');
  assert.equal(nc.commands.build[0], 'docker');
  assert.equal(readDef('next_node_v1').build.build[0], 'npm');
});

test('WordPress 4 套：初始化（语言/国家/省份/币种）+ 站内定时任务 + 模板库同步退路（验收清单 4/6 条）', () => {
  for (const id of ['astra', 'kadence', 'blocksy', 'botiga']) {
    const pkg = tp.load(id, {}).pkg;
    assert.equal(pkg.init.wp_lang, 'zh_CN', id + ' 语言');
    assert.equal(pkg.init.wc_country, 'CN', id + ' 国家');
    assert.equal(pkg.init.wc_state, 'CN1', id + ' 省份（中国地址必须带）');
    assert.equal(pkg.init.wc_currency, 'CNY', id + ' 币种');
    assert.equal(pkg.init.wp_cron, true, id + ' 站内定时任务');
    assert.ok(pkg.runtime_external.length >= 1 && pkg.runtime_external.every((e) => e.fallback && !e.fallback.includes('待补')),
      id + ' 外网依赖要逐项写清退路（不能留「待补」）');
  }
  const sh = fs.readFileSync(path.join(__dirname, '..', '..', 'jxz-pipelines', 'scripts', 'wp_woocommerce_v1_deploy.sh'), 'utf8');
  assert.ok(sh.includes('woocommerce_default_country'), '部署脚本要预置国家+省份');
  assert.ok(sh.includes('woocommerce_currency'), '部署脚本要预置币种');
  assert.ok(sh.includes('woocommerce_cod_settings'), '部署脚本要开货到付款');
  assert.ok(sh.includes('jxz-wp-cron'), '部署脚本要装系统 crontab 打 wp-cron.php');
  assert.ok(sh.includes('wpj cron event run --due-now'), '部署脚本要真跑一次到期 cron 事件');
  assert.ok(!sh.includes('config set DISABLE_WP_CRON'), '不能设 DISABLE_WP_CRON（astra-sites test_cron 会拒绝批量导入）');
  assert.ok(sh.includes('astra_sites_initial_sync') && sh.includes('astra_sites_process_auto_sync_library'), 'astra-sites 同步退路过滤器');
  assert.ok(sh.includes('jxz_astra_remote_sync on') && sh.includes('wp-cron.php'), '部署回执里要给 astra 模板导入的前置提示（loopback + 同步开关）');
});

// ---------- T2b：patch_ops / init_ops（用合成源目录模拟上游文件，验证可复现改法与初始化写入） ----------
const os = require('os');

function fixtureFor(pkg) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tplpkg-'));
  const ops = [].concat((pkg.commands && pkg.commands.patch_ops) || [], (pkg.init && pkg.init.ops) || []);
  for (const o of ops) {
    if (o.op === 'remove') {
      for (const rel of o.paths) { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); }
    } else if (o.op === 'replace') {
      const f = path.join(dir, o.file);
      if (!fs.existsSync(f)) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, o.find); }
      else { const cur = fs.readFileSync(f, 'utf8'); if (!cur.includes(o.find)) fs.writeFileSync(f, cur + '\n' + o.find); }
    } else if (o.op === 'regex_replace') {
      for (const rel of o.files) {
        const f = path.join(dir, rel);
        if (!fs.existsSync(f)) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, "a https://images.unsplash.com/p1 b https://cdn.pixabay.com/photo/x.png c"); }
      }
    }
  }
  return dir;
}

test('Batch1 5 套都有 patch_ops/init_ops，且 ops 能在合成源上零错误应用并写入用户域名', () => {
  const vars = { site_url: 'https://demo.example.com', site_title: '演示站', language: 'zh-cn' };
  for (const id of ['hugo-papermod', 'starlight', 'astropaper', 'astrowind', 'screwfast']) {
    const pkg = tp.load(id, {}).pkg;
    assert.ok(Array.isArray(pkg.commands.patch_ops), id + ' 缺 patch_ops');
    assert.ok(Array.isArray(pkg.init.ops) && pkg.init.ops.length, id + ' 缺 init.ops');
    const dir = fixtureFor(pkg);
    const pr = tp.applyPatches(dir, pkg, vars);
    const ir = tp.applyInit(dir, pkg, vars);
    assert.deepEqual(pr.errors, [], id + ' 补丁错误');
    assert.deepEqual(pr.missing, [], id + ' 补丁缺失锚点');
    assert.deepEqual(ir.errors, [], id + ' 初始化错误');
    assert.deepEqual(ir.missing, [], id + ' 初始化缺失锚点');
    // 初始化一定把用户域名写进某个文件
    let found = false;
    const walk = (d) => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else if (/\.(ts|mjs|js|yaml|yml|toml|md|astro)$/.test(f)) { if (fs.readFileSync(p, 'utf8').includes('https://demo.example.com')) found = true; } } };
    walk(dir);
    assert.ok(found, id + ' 初始化没写入用户域名');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('screwfast 补丁：inferSize 改固定尺寸 + unsplash 换占位 + image passthrough', () => {
  const pkg = tp.load('screwfast', {}).pkg;
  const dir = fixtureFor(pkg);
  tp.applyPatches(dir, pkg, {});
  const t = fs.readFileSync(path.join(dir, 'src/components/sections/testimonials/TestimonialItem.astro'), 'utf8');
  assert.ok(!t.includes('inferSize') && t.includes('width={32}'), 'TestimonialItem inferSize 未替换');
  const m = fs.readFileSync(path.join(dir, 'src/components/ui/links/MegaMenuLink.astro'), 'utf8');
  assert.ok(!m.includes('inferSize') && m.includes('width={128}'));
  const home = fs.readFileSync(path.join(dir, 'src/views/HomeView.astro'), 'utf8');
  assert.ok(!home.includes('images.unsplash.com') && home.includes('/images/placeholder.png'));
  const cfg = fs.readFileSync(path.join(dir, 'astro.config.mjs'), 'utf8');
  assert.ok(cfg.includes('passthroughImageService()'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('astrowind 补丁：字体本地化 + inferSize 固定尺寸 + 远程 OG 跳过 getImage', () => {
  const pkg = tp.load('astrowind', {}).pkg;
  const dir = fixtureFor(pkg);
  tp.applyPatches(dir, pkg, {});
  const cfg = fs.readFileSync(path.join(dir, 'astro.config.ts'), 'utf8');
  assert.ok(cfg.includes('fontProviders.local()') && !cfg.includes('fontProviders.fontsource()'));
  const hero = fs.readFileSync(path.join(dir, 'src/components/widgets/Hero.astro'), 'utf8');
  assert.ok(!hero.includes('inferSize') && hero.includes('width: 1024, height: 576'));
  const img = fs.readFileSync(path.join(dir, 'src/utils/images.ts'), 'utf8');
  assert.ok(img.includes('远程图片跳过 getImage'));
  fs.rmSync(dir, { recursive: true, force: true });
});
