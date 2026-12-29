#!/usr/bin/env bash
# wp_woocommerce_v1 — 固定部署脚本（jxz-client 经 SSH 把本脚本送到目标机 bash 执行；不在本地跑）
# 由环境变量传参（jxz-client 会做字符白名单校验）：
#   JXZ_WEB_ROOT JXZ_SITE_URL JXZ_SITE_TITLE JXZ_SNAPSHOT_DIR JXZ_DB_NAME JXZ_DB_USER
#   JXZ_WP_VERSION JXZ_WOO_VERSION JXZ_THEME
#   JXZ_SITE_LANG JXZ_WC_COUNTRY JXZ_WC_STATE JXZ_WC_CURRENCY JXZ_TIMEZONE JXZ_WP_CRON JXZ_ASTRA_REMOTE_SYNC
# 红线：口令只在服务器端随机生成（不打印、不进证据）；人工门（登录/实名/付款/备案）不在本脚本里做。
set -euo pipefail

# WP-CLI 3.x 去掉了 --memory-limit 全局参数：直接用 php -d 提升内存（Woo 启动吃内存；基线 WP 内存 512MB（muse 已验通；模板包验收清单写死 512））
WP_BIN="${WP_BIN:-$(command -v wp || true)}"
wpj() { php -d memory_limit=512M "$WP_BIN" "$@" --allow-root; }

WEB_ROOT="${JXZ_WEB_ROOT:-/var/www/jxz-site}"
SNAP_DIR="${JXZ_SNAPSHOT_DIR:-/var/backups/jxz}"
DB_NAME="${JXZ_DB_NAME:-jxz_wp}"
DB_USER="${JXZ_DB_USER:-jxz_wp}"
WP_VER="${JXZ_WP_VERSION:?missing JXZ_WP_VERSION}"
WOO_VER="${JXZ_WOO_VERSION:?missing JXZ_WOO_VERSION}"
THEME="${JXZ_THEME:-astra}"
SITE_URL="${JXZ_SITE_URL:-http://localhost}"
SITE_TITLE="${JXZ_SITE_TITLE:-My Site}"
SITE_LANG="${JXZ_SITE_LANG:-zh_CN}"
WC_COUNTRY="${JXZ_WC_COUNTRY:-CN}"
WC_STATE="${JXZ_WC_STATE:-CN1}"        # WooCommerce 中国省份码：CN1 北京（中国地址必须带省份，没预置下单会卡）
WC_CURRENCY="${JXZ_WC_CURRENCY:-CNY}"
TIMEZONE="${JXZ_TIMEZONE:-Asia/Shanghai}"
WP_CRON_ENABLE="${JXZ_WP_CRON:-1}"     # 1 = 装系统 crontab 每 5 分钟打 wp-cron.php（页面访问触发的自带 wp-cron 保留）
ASTRA_SYNC_DEFAULT="${JXZ_ASTRA_REMOTE_SYNC:-0}"   # 1 = 允许 Starter Templates 自动同步外网模板库（默认关，见文末退路）

say() { printf '[jxz] %s\n' "$*" >&2; }

mkdir -p "$SNAP_DIR"
SNAPSHOT_ID=""
if [ -f "$WEB_ROOT/wp-config.php" ]; then
  SNAPSHOT_ID="snap_$(date -u +%Y%m%d%H%M%S)"
  tar -C "$(dirname "$WEB_ROOT")" -czf "$SNAP_DIR/$SNAPSHOT_ID.tar.gz" "$(basename "$WEB_ROOT")"
  say "snapshot saved: $SNAPSHOT_ID"
fi

if ! command -v wp >/dev/null 2>&1; then
  echo "WP_CLI_MISSING: 目标机没有 wp-cli；先按 https://wp-cli.org/ 安装（锁版本由 preflight 校验）。" >&2
  exit 21
fi

mkdir -p "$WEB_ROOT"
cd "$WEB_ROOT"
if [ -f wp-includes/version.php ]; then
  say "WordPress core already present: skip core download"
else
  wpj core download --version="$WP_VER" --locale=en_US
fi

# 随机口令：从 /dev/urandom 流里取 N 个 hex 字符（不要先 head -c 32 原始字节，那过滤后常常只剩 1–2 位）
rand_hex() { tr -dc 'a-f0-9' < /dev/urandom | head -c "$1" 2>/dev/null || true; }

# 幂等：已有 wp-config.php 说明目标目录之前装过 → 保留原 DB 口令/配置，不重新生成口令、不动数据库账号
if [ -f "$WEB_ROOT/wp-config.php" ]; then
  say "existing wp-config.php found: keep existing db/config (no password rotation)"
else
  DB_PASS="$(rand_hex 32)"
  if [ "${#DB_PASS}" -lt 16 ]; then DB_PASS="$(date +%s%N | sha256sum | cut -c1-32)"; fi
  # 数据库：优先 root 本地 socket 建库建用户；没有权限时明确失败，不静默降级
  MYSQL_ROOT=(mysql --protocol=socket -uroot)
  if ! "${MYSQL_ROOT[@]}" -e "SELECT 1" >/dev/null 2>&1; then
    echo "DB_ADMIN_UNAVAILABLE: 目标机 mysql root 本地登录不可用，无法建库/建用户；请先手工准备数据库后重试。" >&2
    exit 22
  fi
  "${MYSQL_ROOT[@]}" -e "CREATE DATABASE IF NOT EXISTS \`$DB_NAME\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE USER IF NOT EXISTS '$DB_USER'@'localhost' IDENTIFIED BY '$DB_PASS'; ALTER USER '$DB_USER'@'localhost' IDENTIFIED BY '$DB_PASS'; GRANT ALL ON \`$DB_NAME\`.* TO '$DB_USER'@'localhost'; FLUSH PRIVILEGES;"
  wpj config create --dbname="$DB_NAME" --dbuser="$DB_USER" --dbpass="$DB_PASS" --dbhost=localhost
fi
# 模板包验收清单：WP 内存写死 512MB（muse 2026-12-25 验通 512；PHP 默认 128MB 建商品会失败）
# 放在分支外：重跑到已有 wp-config.php 的旧站也把上限收敛回 512M
wpj config set WP_MEMORY_LIMIT 512M

ADMIN_USER="jxzadmin"
if wpj core is-installed >/dev/null 2>&1; then
  say "WordPress already installed: skip core install"
else
  ADMIN_PASS="$(rand_hex 24)"
  if [ "${#ADMIN_PASS}" -lt 16 ]; then ADMIN_PASS="$(date +%s%N | sha256sum | cut -c1-24)"; fi
  wpj core install --url="$SITE_URL" --title="$SITE_TITLE" --admin_user="$ADMIN_USER" --admin_password="$ADMIN_PASS" --admin_email="admin@example.invalid" --skip-email
  # 管理员口令只写本机 root-only 文件；不进日志、不进证据（umask 只在子 shell 里生效，别泄漏给后面建文件）
  ( umask 077; printf '%s' "$ADMIN_PASS" > /root/.jxz-admin-pass )
  say "admin password saved to /root/.jxz-admin-pass (0600)"
fi

wpj plugin install woocommerce --version="$WOO_VER" --activate
if wpj theme list --field=name | grep -qx "$THEME"; then
  wpj theme activate "$THEME"
else
  wpj theme install "$THEME" --activate
fi

# ---------- 模板包初始化（验收清单 4. 初始化写用户自己的）：域名 / 语言 / 国家 / 省份 / 币种 / 时区 / COD ----------
# 重跑也收敛到同一个值；单项失败只打一行 say 不把已装好的站点判失败，但成败要进回执（init_ok / cod_enabled），不让软失败悄悄过去
INIT_OK="1"
wpj option update home "$SITE_URL" >/dev/null 2>&1 || { say "home update skipped"; INIT_OK="0"; }
wpj option update siteurl "$SITE_URL" >/dev/null 2>&1 || { say "siteurl update skipped"; INIT_OK="0"; }

# 语言：装语言包并激活；服务器拉不到翻译包时回退英文（WPLANG 也不设，回执如实报 en_US），不致命
if [ -n "$SITE_LANG" ] && [ "$SITE_LANG" != "en_US" ]; then
  if wpj language core install "$SITE_LANG" --activate >/dev/null 2>&1; then
    say "language pack activated: $SITE_LANG"
    wpj option update WPLANG "$SITE_LANG" >/dev/null 2>&1 || { say "WPLANG update skipped"; INIT_OK="0"; }
  else
    say "language pack unavailable (kept en_US): $SITE_LANG"
    SITE_LANG="en_US"
    INIT_OK="0"
  fi
fi

# WooCommerce：中国地址必须带省份 → 默认国家/省份、币种、时区写进站点，不留上游默认（US / USD）
wpj option update woocommerce_default_country "${WC_COUNTRY}:${WC_STATE}" >/dev/null 2>&1 || { say "wc_default_country skipped"; INIT_OK="0"; }
wpj option update woocommerce_currency "$WC_CURRENCY" >/dev/null 2>&1 || { say "wc_currency skipped"; INIT_OK="0"; }
wpj option update woocommerce_currency_pos left >/dev/null 2>&1 || true
wpj option update timezone_string "$TIMEZONE" >/dev/null 2>&1 || { say "timezone skipped"; INIT_OK="0"; }
# 货到付款（验收清单 7 验过的下单链路）；真支付网关 / 回调 / 退款不在本脚本里接
COD_OK="0"
if wpj eval '$s = (array) get_option("woocommerce_cod_settings", array()); $s["enabled"] = "yes"; update_option("woocommerce_cod_settings", $s);' >/dev/null 2>&1; then
  COD_OK="1"
else
  say "cod enable skipped"
fi

# ---------- 站内定时任务（验收清单 6. 部署时配好并验它真跑） ----------
# 不设 DISABLE_WP_CRON=true —— Starter Templates(astra-sites) 的 test_cron() 见到这个常量会直接拒绝批量导入。
# 做法：系统 crontab 每 5 分钟打一次 wp-cron.php（兜底），页面访问触发的自带 wp-cron 保留。
CRON_MODE="page"
CRON_DUE_OK="0"
if [ "$WP_CRON_ENABLE" = "1" ]; then
  if command -v crontab >/dev/null 2>&1; then
    PHP_BIN="$(command -v php || true)"
    if [ -n "$PHP_BIN" ]; then
      # 路径加单引号：safeEnvVal 允许 web_root 带空格，裸 cd 会拆断（单引号本身被白名单挡住）
      CRON_LINE="*/5 * * * * cd '$WEB_ROOT' && '$PHP_BIN' -d memory_limit=512M wp-cron.php >/dev/null 2>&1 # jxz-wp-cron"
      if { crontab -l 2>/dev/null | grep -v 'jxz-wp-cron$' || true; echo "$CRON_LINE"; } | crontab - 2>/dev/null \
         && crontab -l 2>/dev/null | grep -q 'jxz-wp-cron$'; then
        CRON_MODE="system"
        say "wp-cron installed to crontab (*/5 min)"
      else
        say "crontab install failed; keep page-visit wp-cron"
      fi
    else
      say "php not found; skip crontab install (keep page-visit wp-cron)"
    fi
  else
    say "crontab not found; keep page-visit wp-cron"
  fi
  # 真跑：先清掉可能残留的 doing_cron 锁（WP 自带 loopback spawn 留的 60s 锁；用 wp transient delete 清不掉——
  # 那条命令自己在收尾时又会 spawn 一次把锁写回去，所以直接改 DB 里的锁值，且关掉这次 CLI 的 spawn）。
  # 不解锁的话 due-now 会直接「already in progress」跳过，什么事件都没跑。
  ( cd "$WEB_ROOT" && php -d memory_limit=512M -r 'define("DISABLE_WP_CRON", true); require "wp-load.php"; global $wpdb; $wpdb->update($wpdb->options, array("option_value" => "1"), array("option_name" => "_transient_doing_cron"));' >/dev/null 2>&1 ) || true
  if CRON_OUT="$(wpj cron event run --due-now 2>&1)"; then
    if printf '%s' "$CRON_OUT" | grep -q 'already in progress'; then
      say "wp-cron due-now skipped (another run in progress)"
    else
      CRON_DUE_OK="1"; say "wp-cron due-now ran ok"
    fi
  else
    say "wp-cron due-now failed (not fatal; next cron tick retries)"
  fi
  if [ "$CRON_MODE" = "system" ]; then
    if ( cd "$WEB_ROOT" && php -d memory_limit=512M wp-cron.php >/dev/null 2>&1 ); then
      say "wp-cron.php direct run ok"
    else
      say "wp-cron.php direct run failed"
    fi
  fi
fi

# ---------- 外网依赖退路（验收清单 6.）：Astra 入门模板库同步 ----------
# 部署只装主题 + WooCommerce，不装 Starter Templates(astra-sites) → 默认没有模板库外网同步依赖。
# 用户日后自己启用 astra-sites 时：它会在后台访问时自动同步 websitedemos.net 模板库（外网 + wp-cron）。
# 退路 = 这个 mu-plugin 默认把自动同步关掉（站点 / 主题 / 下单不受影响）；
#        服务器能出网、要用模板库时：wp option update jxz_astra_remote_sync on
ASTRA_SYNC_MODE="off"
if [ "$ASTRA_SYNC_DEFAULT" = "1" ]; then ASTRA_SYNC_MODE="on"; fi
mkdir -p "$WEB_ROOT/wp-content/mu-plugins"
chmod 755 "$WEB_ROOT/wp-content/mu-plugins"
cat > "$WEB_ROOT/wp-content/mu-plugins/jxz-remote-sync-guard.php" <<'PHP'
<?php
/**
 * Plugin Name: jxz remote sync guard
 * Description: 默认关闭 Starter Templates(astra-sites) 的外网模板库自动同步；需要模板库时 wp option update jxz_astra_remote_sync on。
 */
if ( 'on' !== get_option( 'jxz_astra_remote_sync', 'off' ) ) {
	add_filter( 'astra_sites_initial_sync', '__return_false', 20 );
	add_filter( 'astra_sites_process_sync_batch', '__return_false', 20 );
	add_filter( 'astra_sites_process_auto_sync_library', '__return_false', 20 );
}
PHP
chmod 644 "$WEB_ROOT/wp-content/mu-plugins/jxz-remote-sync-guard.php"

# Astra 入门模板导入提示（2026-12-29 自测）：同步开关默认关；真导入要打开且域名可 loopback 到 wp-cron.php
if [ "$THEME" = "astra" ]; then
  say "astra-sites 导入提示：先 wp option update jxz_astra_remote_sync on，且站点域名能被服务器自己访问到 wp-cron.php（否则 Batch Not Start 静默退出；系统 crontab 不替代）"
fi

WP_INSTALLED="$(wpj core version)"
WOO_INSTALLED="$(wpj plugin get woocommerce --field=version 2>/dev/null || echo unknown)"
printf '{"snapshot_id":"%s","wp_version":"%s","woocommerce_version":"%s","theme":"%s","web_root":"%s","site_lang":"%s","wc_default_country":"%s:%s","wc_currency":"%s","timezone":"%s","init_ok":"%s","cod_enabled":"%s","wp_cron_mode":"%s","wp_cron_due_now_ok":"%s","remote_sync_guard":"%s"}\n' \
  "$SNAPSHOT_ID" "$WP_INSTALLED" "$WOO_INSTALLED" "$THEME" "$WEB_ROOT" "$SITE_LANG" "$WC_COUNTRY" "$WC_STATE" "$WC_CURRENCY" "$TIMEZONE" "$INIT_OK" "$COD_OK" "$CRON_MODE" "$CRON_DUE_OK" "$ASTRA_SYNC_MODE"
