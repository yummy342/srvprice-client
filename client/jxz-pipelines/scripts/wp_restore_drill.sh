#!/usr/bin/env bash
# wp_restore_drill — 恢复演练：把备份解到临时隔离目录校验能恢复（不动线上目录），用完清掉。
# 环境变量：JXZ_SNAPSHOT_DIR JXZ_BACKUP_REF（只接受快照名，不许路径）
set -euo pipefail

SNAP_DIR="${JXZ_SNAPSHOT_DIR:-/var/backups/jxz}"
REF="${JXZ_BACKUP_REF:?missing backup ref}"

case "$REF" in
  */*|*..*) echo "BAD_BACKUP_REF: 只接受快照名（不能带路径）" >&2; exit 41 ;;
esac

TAR="$SNAP_DIR/$REF"
if [ ! -f "$TAR" ] && [ -f "$TAR.tar.gz" ]; then TAR="$TAR.tar.gz"; fi
if [ ! -f "$TAR" ]; then
  echo "BACKUP_NOT_FOUND: $TAR" >&2
  exit 42
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
tar -xzf "$TAR" -C "$TMP"
FILES="$(find "$TMP" -type f | wc -l | tr -d ' ')"
if [ "$FILES" -lt 1 ]; then
  echo "RESTORE_EMPTY: 备份解出来是空的" >&2
  exit 43
fi
HAS_CFG=false
if find "$TMP" -name wp-config.php | grep -q .; then HAS_CFG=true; fi
printf '{"ok":true,"restored_files":%s,"has_wp_config":%s}\n' "$FILES" "$HAS_CFG"
