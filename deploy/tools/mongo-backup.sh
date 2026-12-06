#!/usr/bin/env bash
# Export a Mongo archive through the existing Compose mongo service.
# Usage: deploy/tools/mongo-backup.sh [output-directory]
# BACKUP_HOST_PATH defaults relative to deploy; Mongo credentials/database and COMPOSE come
# from the private deployment environment. NAVFLEET_PROJECT disambiguates running stacks.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
COMPOSE_FILE="$DEPLOY_DIR/docker-compose.yml"

# Load deployment credentials without printing their values.
if [[ -f "$DEPLOY_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$DEPLOY_DIR/.env"
  set +a
fi

# Explicit output directory overrides BACKUP_HOST_PATH; resolve relative paths against deploy
# to match the overlay and restore drill.
OUT_DIR="${1:-${BACKUP_HOST_PATH:-./backups}}"
if [[ "$OUT_DIR" != /* ]]; then
  OUT_DIR="$DEPLOY_DIR/${OUT_DIR#./}"
fi

MONGO_USER="${MONGO_INITDB_ROOT_USERNAME:-root}"
MONGO_PASS="${MONGO_INITDB_ROOT_PASSWORD:-example}"
MONGO_DB="${MONGO_DB_NAME:-fleet_monitor}"
COMPOSE="${COMPOSE:-docker compose}"
# shellcheck source=compose-project.sh
source "$SCRIPT_DIR/compose-project.sh"
resolve_compose_project

mkdir -p "$OUT_DIR"
# UTC, like backup-loop.sh, so the two kinds of archive sort together by name.
STAMP="$(date -u +%Y%m%d-%H%M%S)"
ARCHIVE="$OUT_DIR/${MONGO_DB}-${STAMP}.gz"

echo "备份数据库 '${MONGO_DB}' → ${ARCHIVE}"
# Publish only completed manual archives: the drill selects the newest .gz, so a partial
# dump must not have the completed filename.
trap 'rm -f "$ARCHIVE.partial"; [[ -z "${CONFIG_ARCHIVE:-}" ]] || rm -f "$CONFIG_ARCHIVE.partial"' EXIT
# Disable TTY for binary redirection; pass credentials through container environment rather
# than embedding them in the stored command. Privileged process inspection remains possible.
$COMPOSE -f "$COMPOSE_FILE" exec -T \
  -e MONGO_PASS="$MONGO_PASS" \
  mongo sh -c \
  "mongodump --quiet --archive --gzip --username='${MONGO_USER}' --password=\"\$MONGO_PASS\" --authenticationDatabase=admin --db='${MONGO_DB}'" \
  > "$ARCHIVE.partial"
mv "$ARCHIVE.partial" "$ARCHIVE"

SIZE="$(du -h "$ARCHIVE" | cut -f1)"
echo "完成：${ARCHIVE} (${SIZE})"

# Runtime JSON and map assets are the other half of a restore; pair them by timestamp.
# Use .config.tgz so the drill's .gz selection remains database-only. Exclude .last-good,
# which is regenerated after a clean configuration load.
CONFIG_DIR="${CONFIG_RUNTIME_HOST_PATH:-../config-runtime}"
if [[ "$CONFIG_DIR" != /* ]]; then
  CONFIG_DIR="$DEPLOY_DIR/$CONFIG_DIR"
fi
if [[ -d "$CONFIG_DIR" ]]; then
  CONFIG_ARCHIVE="$OUT_DIR/${MONGO_DB}-${STAMP}.config.tgz"
  tar -czf "$CONFIG_ARCHIVE.partial" --exclude=./.last-good -C "$CONFIG_DIR" .
  mv "$CONFIG_ARCHIVE.partial" "$CONFIG_ARCHIVE"
  echo "配置：${CONFIG_ARCHIVE} ($(du -h "$CONFIG_ARCHIVE" | cut -f1))"
else
  echo "⚠ 找不到配置目录 ${CONFIG_DIR}，本次只备份了数据库" >&2
fi
echo "提示：请将归档同步到异地/对象存储，并按保留策略清理旧备份（如保留最近 14 份）。"
