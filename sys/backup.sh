#!/bin/bash
set -euo pipefail

APP_DIR="/var/www/displaynetworks"
if [ "$EUID" -eq 0 ]; then
    APP_USER=$(stat -c '%U' "$APP_DIR")
    exec sudo -u "$APP_USER" bash "$0" "$@"
fi

ENV_FILE="$APP_DIR/.env-prod"
LOG_FILE="$APP_DIR/dn.log"
exec > >(tee -a "$LOG_FILE") 2>&1
umask 077

export NVM_DIR="$HOME/.nvm"
if [ -s "$NVM_DIR/nvm.sh" ]; then
    source "$NVM_DIR/nvm.sh"
    cd "$APP_DIR"
    nvm use >/dev/null
fi

STAGE=""
cleanup() {
    local status=$?
    if [ "$status" -ne 0 ]; then
        failure
    fi
    if [ -n "$STAGE" ] && [ -d "$STAGE" ]; then
        rm -rf "$STAGE"
    fi
    return "$status"
}
failure() {
    echo "$(date '+%Y-%m-%d %H:%M:%S') Backup failed." >&2
    if [ -n "${APP_ADMIN_LOGIN_EMAIL:-}" ]; then
        node "$APP_DIR/sys/notify.js" "$APP_ADMIN_LOGIN_EMAIL" "Backup Failed" \
            "Display Networks server backup failed at $(date)" || echo "Error sending backup notification." >&2
    fi
}
trap cleanup EXIT

if [ ! -f "$ENV_FILE" ]; then
    echo "Error: config file $ENV_FILE not found." >&2
    exit 1
fi
cd "$APP_DIR"
STAGE=$(mktemp -d)
source "$APP_DIR/sys/load-env.sh"

for name in BACKUP_TYPE BACKUP_HOST BACKUP_USER BACKUP_PASSWORD; do
    if [ -z "${!name:-}" ]; then
        echo "Error: $name is not configured." >&2
        exit 1
    fi
done

DATABASE_PATH=$(node -p "require('node:path').resolve(process.cwd(), process.env.LOWDB_PATH || 'data/displaynetworks.jsonl')")
if [ ! -s "$DATABASE_PATH" ]; then
    echo "Error: lowdb data file is missing or empty." >&2
    exit 1
fi

cp "$DATABASE_PATH" "$STAGE/database.jsonl"
LOWDB_PATH="$STAGE/database.jsonl" node --input-type=module -e \
    "import { initializeStore } from './dist/server/store.js'; await initializeStore();"
cp "$ENV_FILE" "$STAGE/app.env"
printf '%s\n' 'displaynetworks-lowdb-v2' > "$STAGE/format.txt"
ARCHIVE="backup_$(date +%Y-%m-%d_%H%M%S).zip"
zip -qj "$STAGE/$ARCHIVE" "$STAGE/database.jsonl" "$STAGE/app.env" "$STAGE/format.txt"

export RCLONE_CONFIG_MYREMOTE_TYPE="$BACKUP_TYPE"
export RCLONE_CONFIG_MYREMOTE_HOST="$BACKUP_HOST"
export RCLONE_CONFIG_MYREMOTE_USER="$BACKUP_USER"
export RCLONE_CONFIG_MYREMOTE_PASS
RCLONE_CONFIG_MYREMOTE_PASS=$(rclone obscure "$BACKUP_PASSWORD")
rclone --config /dev/null copy "$STAGE/$ARCHIVE" myremote:/ -q
rclone --config /dev/null delete myremote:/ --include 'backup_*.zip' --min-age "${BACKUP_RETENTION:-10d}" -q
echo "$(date '+%Y-%m-%d %H:%M:%S') Backup created and uploaded: $ARCHIVE"
