#!/usr/bin/env bash
# wp_woocommerce_update — 固定更新脚本（jxz-client 经 SSH 送 stdin 执行；不在本地跑）
# 顺序：先整站 tar 快照 → wp core update / update-db → 插件更新 → verify-checksums → 输出前后版本。
# 环境变量：JXZ_WEB_ROOT JXZ_SNAPSHOT_DIR
# 红线：只做「备份→更新→校验→回报」，不碰登录/付款等人工门。
set -euo pipefail

# WP-CLI 3.x 去掉了 --memory-limit 全局参数：直接用 php -d 提升内存（Woo 启动吃内存；基线 WP 内存 512MB（muse 已验通；模板包验收清单写死 512））
WP_BIN="${WP_BIN:-$(command -v wp || true)}"
wpj() { php -d memory_limit=512M "$WP_BIN" "$@" --allow-root; }

WEB_ROOT="${JXZ_WEB_ROOT:-/var/www/jxz-site}"
SNAP_DIR="${JXZ_SNAPSHOT_DIR:-/var/backups/jxz}"
say() { printf '[jxz] %s\n' "$*" >&2; }

if [ ! -f "$WEB_ROOT/wp-config.php" ]; then
  echo "WP_NOT_INSTALLED: 没找到 $WEB_ROOT/wp-config.php" >&2
  exit 31
fi
if ! command -v wp >/dev/null 2>&1; then
  echo "WP_CLI_MISSING: 目标机没有 wp-cli" >&2
  exit 21
fi

mkdir -p "$SNAP_DIR"
SNAP_ID="snap_$(date -u +%Y%m%d%H%M%S)_update"
tar -C "$(dirname "$WEB_ROOT")" -czf "$SNAP_DIR/$SNAP_ID.tar.gz" "$(basename "$WEB_ROOT")"
say "backup before update: $SNAP_ID"

CORE_BEFORE="$(wpj core version --path="$WEB_ROOT")"
PLUG_BEFORE="$(wpj plugin list --path="$WEB_ROOT" --format=json | tr -d ' \n' | sha256sum | cut -c1-16)"

wpj core update --path="$WEB_ROOT"
wpj core update-db --path="$WEB_ROOT"
wpj plugin update --all --path="$WEB_ROOT"
wpj core verify-checksums --path="$WEB_ROOT"

CORE_AFTER="$(wpj core version --path="$WEB_ROOT")"
PLUG_AFTER="$(wpj plugin list --path="$WEB_ROOT" --format=json | tr -d ' \n' | sha256sum | cut -c1-16)"

printf '{"snapshot_id":"%s","from_version":"core:%s;plugins:%s","to_version":"core:%s;plugins:%s"}\n' \
  "$SNAP_ID" "$CORE_BEFORE" "$PLUG_BEFORE" "$CORE_AFTER" "$PLUG_AFTER"
