# 模板包清单（pipelines/templates/<template_id>.json）

对照《建小站统一稿 2026-12-28》§三「模板包验收清单（定版草案）」逐套登记：
锁版本 / 锁命令 / 断网能构建 / 初始化写用户域名与语言 / 内存写死 / 外网依赖退路 / 真装证据 / 卡片写实。
runner 在 `lib/runner.js` 的 `runTask` 里按 templateId 读本目录：**仅当 `pipeline_ref` 与任务管路一致**时合并覆盖管线默认
（pins / build.install_pre / build.install / build.build / build.out_dir / pre_build_remove / post_build / patch_ops / init.ops）。校验与测试见 `lib/templatepkg.js` + `test/templatepkg.test.js`。

## 字段
- `upstream {repo, commit}`、`pins {node/hugo/php/...}`
- `commands {install_pre, install, build, out_dir, pre_build_remove[], post_build[], patch_ops[], note}`（install_pre = 构建前配置，如 jekyll 的 bundle config，可多条）
- `init {site_url, language, wp_lang/wc_country/wc_state/wc_currency, ops[], notes}`（初始化要写进用户自己的域名/语言/站点配置）
- `offline_build {required, strategy, verified}`（断网复跑是否已做）
- `runtime_external [{what, when, fallback}]`（运行时外网依赖与退路）
- `memory {wp_cli_php_mb, wp_memory_limit_mb}`（WordPress 套必须写死 ≥512MB）
- `evidence {ref, built_at, note}`（真装/真构建证据文件）
- `checklist {lock_version, lock_command, offline_build, init_own, memory_locked, external_deps, real_install, card_claims}`（true / false / null=不适用；false = 待做）
- `status`: draft（清单已立、验收项待补齐）/ verified

## 分批状态（2026-12-29）
- **Batch1 静态 5 套**（hugo-papermod / starlight / astropaper / astrowind / screwfast）：清单已写全（锁 commit、锁命令、初始化、断网策略、外网依赖）；**断网复跑 2026-12-29 全部通过**（165 `docker --network none`，见 `jxz-verify-20261223/offline-build-20261229/summary.md`，checklist.offline_build=true；per-package patches 记在 offline_build.patches）；**初始化写入已脚本化**（init_ops 写站点域名/站名/语言，checklist.init_own=true，2026-12-29 合成源实测通过）。runner 已支持 pre_build_remove（AstroPaper og 路由）与 post_build（ScrewFast process-html）。
- **Batch2 WordPress 4 套**（astra / kadence / blocksy / botiga）：清单已写，部署脚本 `WP_MEMORY_LIMIT` 已按 muse 验通值改 **512M**；**T3 2026-12-29 完成**：部署脚本初始化写语言 zh_CN / 国家 CN:CN1（中国地址必须带省份）/ 币种 CNY / 时区 / 货到付款，站内定时任务装系统 crontab（每 5 分钟打 wp-cron.php）并 `wp cron event run --due-now` 真跑一次，Astra 入门模板库同步退路（不装 astra-sites + mu-plugin 默认关自动同步，`wp option update jxz_astra_remote_sync on` 可开）；checklist.init_own=true；165 容器 astra 从零真跑通过（`jxz-verify-20261223/wp-t3-init-20261229/summary.md`），kadence/blocksy/botiga 共用同一脚本与字段未逐套复跑 T3。
- **Batch3** hugo-fixit / hugo-hextra（清单已写）；jekyll-chirpy / just-the-docs：**T4 2026-12-29 补齐管线 `static_jekyll_preexist_ruby_v1`**（本机预装 Ruby ≥3.3 + bundler，preflight 校 ruby/bundle；bundle config → bundle install → jekyll build）；两套断网复跑通过（165 `--network none`：chirpy 17 页 / just-the-docs 47 页），`init_ops` 写 `_config.yml` 的 url/title/lang 对上游实测命中，`checklist.offline_build/init_own=true`（`jxz-verify-20261223/t45-pipelines-20261229/summary.md`）。
- **Batch4** typecho / nuxt-ui / launch-ui / nextchat / halo：**T5 2026-12-29 补齐管线 `php_sqlite_v1` / `nuxt_node_v1` / `next_node_v1` / `halo_docker_v1`**（`php_sqlite` = php -S + /install.php 探活；`nuxt/next` = npm 构建；`halo`/NextChat 官方镜像 = docker run 冒烟）。165 真跑：typecho /install.php 200、nuxt-ui 断网重建通过、launch-ui 断网首跑发现 `next/font/google` 外网字体 → patch_ops 本地化后断网通过（5 页）、halo 2.27 起来（/ = 404 未初始化、/console/setup = 302）、nextchat 200；nuxt-ui/nextchat/halo 为等价验收。
