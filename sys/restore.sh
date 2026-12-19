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
cd "$APP_DIR"

LATEST=false
OFFLINE=false
FILE_PATH=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        -latest) LATEST=true; shift ;;
        --offline) OFFLINE=true; shift ;;
        -file)
            if [ "$#" -lt 2 ] || [ -z "$2" ] || [[ "$2" == -* ]]; then
                echo "Error: -file requires a backup zip path." >&2
                exit 1
            fi
            FILE_PATH=$2
            shift 2
            ;;
        *) echo "Usage: $0 [-latest | -file /path/to/backup.zip] [--offline]" >&2; exit 1 ;;
    esac
done
if [ "$LATEST" = true ] && [ -n "$FILE_PATH" ]; then
    echo "Error: -latest and -file are mutually exclusive." >&2
    exit 1
fi

STAGE=$(mktemp -d)
STAGED_DATABASE=""
STOPPED=false
cleanup() {
    local status=$?
    if [ "$STOPPED" = true ]; then
        if ! pm2 start displaynetworks; then
            echo "Error: failed to restart displaynetworks; start it manually." >&2
            status=1
        fi
    fi
    if [ -n "$STAGED_DATABASE" ] && [ -f "$STAGED_DATABASE" ]; then
        rm -f "$STAGED_DATABASE"
    fi
    rm -rf "$STAGE"
    return "$status"
}
trap cleanup EXIT
if [ ! -f "$ENV_FILE" ]; then
    echo "Error: config file $ENV_FILE not found." >&2
    exit 1
fi
source "$APP_DIR/sys/load-env.sh"

if [ -n "$FILE_PATH" ]; then
    [ -f "$FILE_PATH" ] || { echo "Error: backup archive not found." >&2; exit 1; }
    ARCHIVE=$(realpath "$FILE_PATH")
else
    for name in BACKUP_TYPE BACKUP_HOST BACKUP_USER BACKUP_PASSWORD; do
        [ -n "${!name:-}" ] || { echo "Error: $name is not configured." >&2; exit 1; }
    done
    export RCLONE_CONFIG_MYREMOTE_TYPE="$BACKUP_TYPE"
    export RCLONE_CONFIG_MYREMOTE_HOST="$BACKUP_HOST"
    export RCLONE_CONFIG_MYREMOTE_USER="$BACKUP_USER"
    export RCLONE_CONFIG_MYREMOTE_PASS
    RCLONE_CONFIG_MYREMOTE_PASS=$(rclone obscure "$BACKUP_PASSWORD")
    rclone --config /dev/null lsf myremote: --include 'backup_*.zip' --files-only > "$STAGE/list"
    mapfile -t BACKUPS < <(sort -r "$STAGE/list" | head -n 10)
    if [ "${#BACKUPS[@]}" -eq 0 ]; then
        echo "Error: no backups found." >&2
        exit 1
    fi
    if [ "$LATEST" = true ]; then
        SELECTED=0
    else
        printf 'Available backups:\n' > /dev/tty
        for i in "${!BACKUPS[@]}"; do printf '%s) %s\n' "$((i + 1))" "${BACKUPS[$i]}" > /dev/tty; done
        read -r -p "Select backup number: " choice < /dev/tty
        if [[ ! "$choice" =~ ^[0-9]+$ ]] || (( choice < 1 || choice > ${#BACKUPS[@]} )); then
            echo "Error: invalid backup selection." >&2
            exit 1
        fi
        SELECTED=$((choice - 1))
    fi
    rclone --config /dev/null copyto "myremote:${BACKUPS[$SELECTED]}" "$STAGE/backup.zip" -q
    ARCHIVE="$STAGE/backup.zip"
fi

if ! unzip -tq "$ARCHIVE" >/dev/null ||
   ! unzip -p "$ARCHIVE" format.txt | grep -qx 'displaynetworks-lowdb-v2' ||
   ! unzip -p "$ARCHIVE" database.jsonl > "$STAGE/database.jsonl" ||
   [ ! -s "$STAGE/database.jsonl" ]; then
    echo "Error: invalid or unsupported lowdb backup archive." >&2
    exit 1
fi
LOWDB_PATH="$STAGE/database.jsonl" node --input-type=module -e \
    "import { initializeStore } from './dist/server/store.js'; await initializeStore();"

DATABASE_PATH=$(node -p "require('node:path').resolve(process.cwd(), process.env.LOWDB_PATH || 'data/displaynetworks.jsonl')")
DATABASE_DIR=$(dirname "$DATABASE_PATH")
mkdir -p "$DATABASE_DIR"
STAGED_DATABASE=$(mktemp "$DATABASE_DIR/.restore.XXXXXXXX")
cp "$STAGE/database.jsonl" "$STAGED_DATABASE"
chmod 600 "$STAGED_DATABASE"

if [ "$OFFLINE" = false ]; then
    command -v pm2 >/dev/null || { echo "Error: pm2 is required to stop the server safely." >&2; exit 1; }
    pm2 describe displaynetworks >/dev/null
    STOPPED=true
    pm2 stop displaynetworks
    pm2 jlist | node -e "let s=''; process.stdin.on('data', x => s += x); process.stdin.on('end', () => { const p = JSON.parse(s).filter(x => x.name === 'displaynetworks'); if (!p.length || p.some(x => x.pm2_env.status !== 'stopped')) process.exit(1); });"
else
    if [ -e "$DATABASE_PATH" ]; then
        echo "Error: --offline is only for a fresh installation with no existing database." >&2
        exit 1
    fi
    if command -v pm2 >/dev/null; then
        if ! pm2 jlist | node -e "let s=''; process.stdin.on('data', x => s += x); process.stdin.on('end', () => { const p = JSON.parse(s).filter(x => x.name === 'displaynetworks'); if (p.some(x => x.pm2_env.status !== 'stopped')) process.exit(1); });"; then
            echo "Error: cannot confirm that displaynetworks is stopped for offline restore." >&2
            exit 1
        fi
    fi
fi

if [ -e "$DATABASE_PATH" ]; then
    PREVIOUS=$(mktemp "$DATABASE_DIR/.pre-restore.XXXXXXXX")
    cp "$DATABASE_PATH" "$PREVIOUS"
    echo "Previous database retained at $PREVIOUS"
fi
mv -f "$STAGED_DATABASE" "$DATABASE_PATH"
STAGED_DATABASE=""
if [ "$STOPPED" = true ]; then
    pm2 start displaynetworks
    STOPPED=false
fi
echo "Lowdb restore complete."
