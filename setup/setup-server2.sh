#!/bin/bash
set -euo pipefail

exec 3>&1 4>&2 5<&0

APP_DIR=/var/www/displaynetworks
TARGET_CLEANUP_DIR=""
ACME_ROOT=/var/www/html
ACME_PROBE=""
STATE_DIR=/var/lib/displaynetworks-setup
ERR_LOG="$STATE_DIR/error.log"
PROGRESS_PID=""
PROGRESS_LINE_ACTIVE=false
STAGE="initialization"
LOG_READY=false

stop_progress() {
    if [[ -n "$PROGRESS_PID" ]]; then
        kill "$PROGRESS_PID" 2>/dev/null || true
        wait "$PROGRESS_PID" 2>/dev/null || true
        PROGRESS_PID=""
    fi
}

cleanup() {
    local exit_code=$?
    stop_progress
    if [[ -n "$ACME_PROBE" ]]; then
        rm -f -- "$ACME_PROBE"
    fi
    if [[ -n "$TARGET_CLEANUP_DIR" && -d "$TARGET_CLEANUP_DIR" ]]; then
        rm -rf "$TARGET_CLEANUP_DIR"
    fi
    if [[ $exit_code -ne 0 ]]; then
        exec 1>&3 2>&4
        printf "\n\033[31mSetup failed during %s (exit %s).\033[0m\n" "$STAGE" "$exit_code" >&2
        if [[ "$LOG_READY" == true ]]; then
            printf "See %s for details. Correct the problem and rerun the same command.\n" "$ERR_LOG" >&2
        fi
    fi
}

trap 'cleanup' EXIT

check_apt_update() {
  local lists_dir=/var/lib/apt/lists
  local update_log="$STATE_DIR/apt-update.log"
  local line path name
  local parse_error='^E: Unable to parse package file (.+) \([0-9]+\)$'

  if DEBIAN_FRONTEND=noninteractive apt-get -qq update >"$update_log" 2>&1; then
    cat "$update_log" >>"$ERR_LOG"
    rm -f -- "$update_log"
    return 0
  fi

  cat "$update_log" >>"$ERR_LOG"
  while IFS= read -r line; do
    if [[ "$line" =~ $parse_error ]]; then
      path=${BASH_REMATCH[1]}
      name=${path#"$lists_dir"/}
      if [[ "$path" == "$lists_dir/$name" && "$name" =~ ^[[:alnum:]_.%+~-]+$ &&
            "$name" != lock && -f "$path" && ! -L "$path" ]]; then
        echo "Removing corrupt cached package index: $path" >>"$ERR_LOG"
        rm -- "$path"
      fi
    fi
  done <"$update_log"
  rm -f -- "$update_log"

  echo "Package index update failed; retrying." >>"$ERR_LOG"
  DEBIAN_FRONTEND=noninteractive apt-get -qq update >>"$ERR_LOG" 2>&1
}

# Resilient wrapper for apt package installation to handle CDN/network drops
apt_install() {
    local retries=3
    local count=0
    local delay=3

    until DEBIAN_FRONTEND=noninteractive apt-get install -y --fix-missing "$@" >>"$ERR_LOG" 2>&1; do
        count=$((count + 1))
        if (( count >= retries )); then
            echo "Error: apt-get install failed after $retries attempts for packages: $*" >&2
            return 1
        fi
        sleep "$delay"
    done
}

ask_var() {
    local var_name=$1
    local prompt_text=$2
    local default_value=$3
    
    if [[ -n "${!var_name:-}" ]]; then
        return 0
    fi

    if [[ "$PROGRESS_LINE_ACTIVE" == true ]]; then
        printf '\n' >&3
        PROGRESS_LINE_ACTIVE=false
    fi

    local input=""
    while [[ -z "$input" ]]; do
        if [[ -n "$default_value" ]]; then
            read -r -p "$prompt_text [$default_value]: " input <&5
            input="${input:-$default_value}"
                else
            read -r -p "$prompt_text (Required): " input <&5
        fi

        if [[ -z "$input" ]]; then
            echo "Error: This field cannot be empty." >&3
        fi
    done

    export "$var_name"="$input"
}

if [ "$(id -u)" -ne "0" ]; then
    echo "This script must be run as root"
    exit 1
fi

RECOVER=false
RESTORE=false

while [[ "$#" -gt 0 ]]; do
    case $1 in
        recover)
            RECOVER=true
            shift
            ;;
        restore)
            RESTORE=true
            shift
            ;;
        *)
            echo "Unknown option: $1"
            exit 1
            ;;
    esac
done

if [ "$RECOVER" = true ] && [ "$RESTORE" = true ]; then
    echo "Error: You cannot specify both 'recover' and 'restore'" >&2
    echo "Use 'recover' for install with environment and restore database from latest backup" >&2
    echo "Use 'restore' for install with restore database from latest backup" >&2
    exit 1
fi

umask 077
if [[ -L "$STATE_DIR" ]]; then
    echo "Error: setup state directory must not be a symlink." >&2
    exit 1
fi
mkdir -p "$STATE_DIR"
if [[ $(stat -c '%u' "$STATE_DIR") != "$EUID" ]]; then
    echo "Error: setup state directory has an unexpected owner." >&2
    exit 1
fi
chmod 700 "$STATE_DIR"
exec 9>"$STATE_DIR/lock"
if ! flock -n 9; then
    echo "Error: another setup is running." >&2
    exit 1
fi
: >> "$ERR_LOG"
LOG_READY=true

MODE=fresh
[[ "$RESTORE" == true ]] && MODE=restore
[[ "$RECOVER" == true ]] && MODE=recover
if [[ -L "$APP_DIR" ]]; then
    echo "Error: application directory must not be a symlink." >&2
    exit 1
fi
if [[ -f "$STATE_DIR/mode" ]]; then
    if [[ $(<"$STATE_DIR/mode") != "$MODE" ]]; then
        echo "Error: retry setup using the original installation mode." >&2
        exit 1
    fi
    if [[ -f "$STATE_DIR/complete" ]]; then
        echo "Setup has already completed; refusing to reinstall." >&2
        exit 1
    fi
else
    if [[ -e "$STATE_DIR/config" || -e "$STATE_DIR/database.done" || -e "$STATE_DIR/complete" ]]; then
        echo "Error: incomplete setup state requires manual inspection." >&2
        exit 1
    fi
    if [[ -e "$APP_DIR/.env-prod" || -e "$APP_DIR/data/displaynetworks.jsonl" ||
          -e "$APP_DIR/data/displaynetworks.json" ]]; then
        echo "Error: existing installation has no setup state; inspect it manually before proceeding." >&2
        exit 1
    fi
    if [[ -d "$APP_DIR" ]] && [[ -n $(find "$APP_DIR" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
        echo "Error: application directory is not empty; inspect it manually before proceeding." >&2
        exit 1
    fi
    printf '%s\n' "$MODE" > "$STATE_DIR/mode.tmp"
    mv -f "$STATE_DIR/mode.tmp" "$STATE_DIR/mode"
fi

save_marker() {
    : > "$STATE_DIR/$1.tmp"
    mv -f "$STATE_DIR/$1.tmp" "$STATE_DIR/$1"
}

load_config() {
    python3 - "$STATE_DIR/config" "$STATE_DIR/values.tmp" <<'PY'
import sys

keys = {
    'PORT', 'DOMAIN', 'TOKEN_SECRET', 'REFRESH_TOKEN_SECRET',
    'APP_ADMIN_LOGIN_EMAIL', 'APP_ADMIN_LOGIN_PASSWORD', 'APP_USER', 'APP_PASSWORD',
    'LOWDB_PATH', 'SEND_EMAIL_HOST', 'SEND_EMAIL_PORT', 'SEND_EMAIL_NAME',
    'SEND_EMAIL_ADDRESS', 'SEND_EMAIL_PASSWORD', 'BACKUP_TYPE', 'BACKUP_HOST',
    'BACKUP_USER', 'BACKUP_PASSWORD', 'BACKUP_FREQUENCY', 'BACKUP_RETENTION',
}
seen = set()
with open(sys.argv[1], encoding='utf-8') as source, open(sys.argv[2], 'wb') as output:
    for line in source:
        key, separator, value = line.rstrip('\n').partition('=')
        if not separator or key not in keys or key in seen or len(value) < 2 or value[0] != '"' or value[-1] != '"':
            raise ValueError('Invalid saved setup configuration')
        seen.add(key)
        output.write(key.encode() + b'\0' + value[1:-1].encode() + b'\0')
if seen != keys:
    raise ValueError('Incomplete saved setup configuration')
PY
    while IFS= read -r -d '' key && IFS= read -r -d '' value; do
        export "$key=$value"
    done < "$STATE_DIR/values.tmp"
    rm -f "$STATE_DIR/values.tmp"
}

check_domain_ip() {
    local domain=${1:-}
    if [[ -z "$domain" ]]; then
        echo "Error: Domain cannot be empty for IP verification." >&2
        return 1
    fi

    # Collect server public IPs (IPv4 and IPv6)
    local server_ips=""
    local v4 v6
    v4=$(curl -4 -s --max-time 5 https://api.ipify.org || curl -4 -s --max-time 5 https://ifconfig.me || true)
    v6=$(curl -6 -s --max-time 5 https://api64.ipify.org || true)
    server_ips=$(printf '%s\n%s\n' "$v4" "$v6" | awk 'NF' | sort -u)

    if [[ -z "$server_ips" ]]; then
        echo "Error: Could not determine server public IP. Ensure the server has internet access." >&2
        return 1
    fi

    # Query Cloudflare DNS-over-HTTPS for A and AAAA records (bypasses /etc/hosts)
    local resolved_ips=""
    if command -v python3 &>/dev/null; then
        resolved_ips=$(python3 - "$domain" <<'PY'
import json
import sys
import urllib.parse
import urllib.request

domain = sys.argv[1]
found = []
for qtype in ("A", "AAAA"):
    url = f"https://cloudflare-dns.com/dns-query?name={urllib.parse.quote(domain)}&type={qtype}"
    req = urllib.request.Request(url, headers={"Accept": "application/dns-json"})
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            for ans in data.get("Answer", []):
                if ans.get("type") in (1, 28) and ans.get("data"):
                    found.append(ans["data"].strip())
    except Exception:
        pass

for ip in sorted(set(found)):
    print(ip)
PY
)
    elif command -v curl &>/dev/null; then
        resolved_ips=$(
            {
                curl -s --max-time 5 -H "Accept: application/dns-json" \
                    "https://cloudflare-dns.com/dns-query?name=${domain}&type=A"
                curl -s --max-time 5 -H "Accept: application/dns-json" \
                    "https://cloudflare-dns.com/dns-query?name=${domain}&type=AAAA"
            } | grep -oE '"data":"[^"]+"' | cut -d'"' -f4 | sort -u
        )
    fi

    if [[ -z "$resolved_ips" ]]; then
        echo "Error: Domain '$domain' does not resolve to any A or AAAA record. Let's Encrypt HTTP-01 validation will fail." >&2
        return 1
    fi

    # Pass if any resolved A/AAAA record matches any detected server public IP
    local matched=false
    local rip sip
    while IFS= read -r rip; do
        while IFS= read -r sip; do
            if [[ "$rip" == "$sip" ]]; then
                matched=true
                break 2
            fi
        done <<< "$server_ips"
    done <<< "$resolved_ips"

    if [[ "$matched" != true ]]; then
        echo "Error: Domain '$domain' resolves to [$(printf '%s ' $resolved_ips | sed 's/ $//')], which does not match this server's public IP(s) [$(printf '%s ' $server_ips | sed 's/ $//')]." >&2
        echo "Update your DNS A/AAAA record (or wait for propagation) before running Let's Encrypt." >&2
        return 1
    fi
}

TOTAL_STEPS=13
fetch_backup() {
    local name hash
    OBSCURED_PASS=$(rclone obscure "$BACKUP_PASSWORD") || return 1
    export RCLONE_CONFIG_MYREMOTE_TYPE="$BACKUP_TYPE"
    export RCLONE_CONFIG_MYREMOTE_HOST="$BACKUP_HOST"
    export RCLONE_CONFIG_MYREMOTE_USER="$BACKUP_USER"
    export RCLONE_CONFIG_MYREMOTE_PASS="$OBSCURED_PASS"

    if [[ ! -f "$STATE_DIR/backup.name" ]]; then
        RAW_BACKUPS=$(rclone --config /dev/null lsf "myremote:" --include "backup_*.zip" --files-only)
        name=$(printf '%s\n' "$RAW_BACKUPS" | sort -r | sed -n '1p')
        if [[ ! "$name" =~ ^backup_[a-zA-Z0-9_.-]+\.zip$ ]]; then
            echo "Error: no valid backup found on remote." >&2
            return 1
        fi
        printf '%s\n' "$name" > "$STATE_DIR/backup.name.tmp"
        mv -f "$STATE_DIR/backup.name.tmp" "$STATE_DIR/backup.name"
    fi
    name=$(<"$STATE_DIR/backup.name")
    if [[ ! "$name" =~ ^backup_[a-zA-Z0-9_.-]+\.zip$ ]]; then
        echo "Error: invalid saved backup name." >&2
        return 1
    fi
    if [[ ! -f "$STATE_DIR/backup.zip" ]]; then
        TARGET_CLEANUP_DIR=$(mktemp -d "$STATE_DIR/download.XXXXXXXX")
        if ! rclone --config /dev/null copy "myremote:$name" "$TARGET_CLEANUP_DIR" -q; then
            echo "error: failed to download backup." >&2
            return 1
        fi
        unzip -tq "$TARGET_CLEANUP_DIR/$name" >/dev/null
        mv "$TARGET_CLEANUP_DIR/$name" "$STATE_DIR/backup.zip"
        rm -rf "$TARGET_CLEANUP_DIR"
        TARGET_CLEANUP_DIR=""
    fi
    if ! unzip -tq "$STATE_DIR/backup.zip" >/dev/null ||
       ! unzip -p "$STATE_DIR/backup.zip" format.txt | grep -qx 'displaynetworks-lowdb-v2'; then
        echo "Error: invalid or unsupported backup." >&2
        return 1
    fi
    hash=$(sha256sum "$STATE_DIR/backup.zip")
    hash=${hash%% *}
    if [[ -f "$STATE_DIR/backup.sha256" ]]; then
        [[ $(<"$STATE_DIR/backup.sha256") == "$hash" ]] || {
            echo "Error: saved backup has changed." >&2
            return 1
        }
    else
        printf '%s\n' "$hash" > "$STATE_DIR/backup.sha256.tmp"
        mv -f "$STATE_DIR/backup.sha256.tmp" "$STATE_DIR/backup.sha256"
    fi
}

if [ "$RECOVER" = true ]; then
    TOTAL_STEPS=17
fi
CURRENT_STEP=0

draw_progress() {
    local percent=$(( CURRENT_STEP * 100 / TOTAL_STEPS ))
    if (( percent > 99 )); then
        percent=99
    fi
    local filled=$((percent * 40 / 100))
    local empty=$((40 - filled))
    printf "\r\033[K\033[32m[%.*s%.*s]\033[0m %3d%%   %s" \
      "$filled" "========================================" \
      "$empty" "                                        " \
      "$percent" "$1" >&3
    PROGRESS_LINE_ACTIVE=true
}

show_progress() {
    CURRENT_STEP=$((CURRENT_STEP + 1))
    draw_progress "${1:-Installing server}"
}

start_progress() {
    if [[ -t 3 ]]; then
        (
            exec 9>&-
            while :; do
                for frame in '|' '/' '-' '\'; do
                    printf '\033[s\r\033[48C%s\033[u' "$frame" >&3
                    sleep 0.25
                done
            done
        ) &
        PROGRESS_PID=$!
    fi
}

draw_progress "Checking package updates"
start_progress
STAGE="package updates"
check_apt_update
STAGE="setup dependencies"
apt_install python3 openssl curl
show_progress "Package updates checked"
stop_progress

if [[ -f "$STATE_DIR/config" ]]; then
    load_config
    draw_progress "Resuming installation"
    start_progress
elif [ "$RECOVER" = true ]; then
    ask_var "BACKUP_TYPE" "rclone type" "ftp"
    ask_var "BACKUP_HOST" "Backup Host" ""
    ask_var "BACKUP_USER" "Backup User" ""
    ask_var "BACKUP_PASSWORD" "Backup Password" ""

    draw_progress "Installing recovery dependencies"
    start_progress
    DEBIAN_FRONTEND=noninteractive apt-get -qq -o=Dpkg::Use-Pty=0 install -y --fix-missing gnupg curl zip unzip rclone python3 >>"$ERR_LOG" 2>&1

    show_progress "Finding latest backup"
    show_progress "Downloading backup"
    fetch_backup
    show_progress "Validating backup"
    if ! unzip -p "$STATE_DIR/backup.zip" app.env 2>/dev/null > "$STATE_DIR/recovery.env.tmp"; then
        echo "error: invalid or unsupported lowdb backup archive." >&2
        exit 1
    fi
    python3 - "$STATE_DIR/recovery.env.tmp" "$STATE_DIR/values.tmp" <<'PY'
import sys

allowed = {
    'DOMAIN', 'TOKEN_SECRET', 'REFRESH_TOKEN_SECRET', 'APP_ADMIN_LOGIN_EMAIL',
    'APP_ADMIN_LOGIN_PASSWORD', 'APP_USER', 'APP_PASSWORD', 'SEND_EMAIL_HOST',
    'SEND_EMAIL_PORT', 'SEND_EMAIL_NAME', 'SEND_EMAIL_ADDRESS', 'SEND_EMAIL_PASSWORD',
    'BACKUP_TYPE', 'BACKUP_HOST', 'BACKUP_USER', 'BACKUP_PASSWORD',
    'BACKUP_FREQUENCY', 'BACKUP_RETENTION',
}
with open(sys.argv[1], encoding='utf-8') as source, open(sys.argv[2], 'wb') as output:
    for line in source:
        key, separator, value = line.rstrip('\n').partition('=')
        if not separator or key not in allowed:
            continue
        if len(value) < 2 or value[0] != '"' or value[-1] != '"':
            raise ValueError(f'Invalid backup environment value: {key}')
        output.write(key.encode() + b'\0' + value[1:-1].encode() + b'\0')
PY
    while IFS= read -r -d '' key && IFS= read -r -d '' value; do
        printf -v "$key" '%s' "$value"
        export "$key"
    done < "$STATE_DIR/values.tmp"
    rm -f "$STATE_DIR/recovery.env.tmp" "$STATE_DIR/values.tmp"
    show_progress "Backup ready"
else
    ask_var "DOMAIN" "Enter Domain" ""
    ask_var "TOKEN_SECRET" "Enter Token Secret" "$(openssl rand -hex 32)"
    ask_var "REFRESH_TOKEN_SECRET" "Enter Refesh Token Secret" "$(openssl rand -hex 32)"
    ask_var "APP_ADMIN_LOGIN_EMAIL" "Admin Login Email" ""
    ask_var "APP_ADMIN_LOGIN_PASSWORD" "Admin Login Password" ""
    ask_var "APP_USER" "App Username" "dnu"
    ask_var "APP_PASSWORD" "App User Password" ""
    ask_var "SEND_EMAIL_HOST" "Send Email Host" ""
    ask_var "SEND_EMAIL_PORT" "Send Email Port" "465"
    ask_var "SEND_EMAIL_NAME" "Send Email Name" ""
    ask_var "SEND_EMAIL_ADDRESS" "Send Email Address" ""
    ask_var "SEND_EMAIL_PASSWORD" "Send Email Password" ""
    ask_var "BACKUP_TYPE" "rclone type" "ftp"
    ask_var "BACKUP_HOST" "Backup Host" ""
    ask_var "BACKUP_USER" "Backup User" ""
    ask_var "BACKUP_PASSWORD" "Backup Password" ""
    ask_var "BACKUP_FREQUENCY" "Backup Frequency" "0 3 * * *"
    ask_var "BACKUP_RETENTION" "Backup Retention" "10d"
    draw_progress "Preparing server"
    start_progress
fi

PORT=3000
export PORT LOWDB_PATH="$APP_DIR/data/displaynetworks.jsonl"

# Reject values that dotenv cannot preserve in the double-quoted format.
for key in PORT DOMAIN TOKEN_SECRET REFRESH_TOKEN_SECRET APP_ADMIN_LOGIN_EMAIL \
    APP_ADMIN_LOGIN_PASSWORD APP_USER APP_PASSWORD LOWDB_PATH SEND_EMAIL_HOST \
    SEND_EMAIL_PORT SEND_EMAIL_NAME SEND_EMAIL_ADDRESS SEND_EMAIL_PASSWORD \
    BACKUP_TYPE BACKUP_HOST BACKUP_USER BACKUP_PASSWORD BACKUP_FREQUENCY BACKUP_RETENTION; do
    value=${!key:?Missing required setup value}
    if [[ "$value" == *\"* || "$value" == *$'\n'* || "$value" == *$'\r'* ||
          "$value" == *'\n'* || "$value" == *'\r'* ]]; then
        echo "Error: $key contains characters unsupported by the environment file." >&2
        exit 1
    fi
done

if [[ ! "$DOMAIN" =~ ^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$ ||
      ! "$APP_USER" =~ ^[a-z_][a-z0-9_-]*$ || "$APP_USER" == root ]]; then
    echo "Error: invalid domain or application username." >&2
    exit 1
fi

if [[ ! -f "$STATE_DIR/config" ]]; then
    python3 - "$STATE_DIR/config.tmp" <<'PY'
import os
import sys

keys = (
    'PORT', 'DOMAIN', 'TOKEN_SECRET', 'REFRESH_TOKEN_SECRET',
    'APP_ADMIN_LOGIN_EMAIL', 'APP_ADMIN_LOGIN_PASSWORD', 'APP_USER', 'APP_PASSWORD',
    'LOWDB_PATH', 'SEND_EMAIL_HOST', 'SEND_EMAIL_PORT', 'SEND_EMAIL_NAME',
    'SEND_EMAIL_ADDRESS', 'SEND_EMAIL_PASSWORD', 'BACKUP_TYPE', 'BACKUP_HOST',
    'BACKUP_USER', 'BACKUP_PASSWORD', 'BACKUP_FREQUENCY', 'BACKUP_RETENTION',
)
with open(sys.argv[1], 'w', encoding='utf-8') as output:
    for key in keys:
        output.write(f'{key}="{os.environ[key]}"\n')
PY
    mv -f "$STATE_DIR/config.tmp" "$STATE_DIR/config"
fi

if [[ "$MODE" != fresh && ! -f "$STATE_DIR/database.done" ]]; then
    STAGE="backup dependencies"
    apt_install rclone unzip
    STAGE="backup download"
    fetch_backup
fi

# Redirect standard output and capture stderr to error log
exec 1>>"$ERR_LOG" 2>&1
LOG_READY=true

show_progress
STAGE="domain verification"
check_domain_ip "$DOMAIN"

show_progress
STAGE="system packages"
mkdir -p "$APP_DIR"

show_progress
apt_install gnupg python3 zip unzip wget rclone

show_progress
STAGE="challenge webroot"
ACME_CHALLENGE_DIR="$ACME_ROOT/.well-known/acme-challenge"
mkdir -p "$ACME_CHALLENGE_DIR"
chmod a+x "$(dirname "$ACME_ROOT")" "$ACME_ROOT" "$ACME_ROOT/.well-known" "$ACME_CHALLENGE_DIR"

apt_install build-essential libssl-dev nginx certbot python3-certbot-nginx
show_progress

NGINX_CONFIG="/etc/nginx/sites-available/$DOMAIN"
STAGE="nginx and certificate"
if [[ ! -f "$STATE_DIR/nginx.done" ]]; then
if [[ ! -f "$STATE_DIR/nginx.intent" && ( -e "$NGINX_CONFIG" || -L "$NGINX_CONFIG" ) ]]; then
    echo "Error: nginx configuration already exists for $DOMAIN." >&2
    exit 1
fi
if [[ ! -f "$STATE_DIR/nginx.intent" && ( -e "/etc/nginx/sites-enabled/$DOMAIN" || -L "/etc/nginx/sites-enabled/$DOMAIN" ) ]]; then
    echo "Error: enabled nginx configuration already exists for $DOMAIN." >&2
    exit 1
fi
save_marker nginx.intent
validate_nginx_candidate() {
    printf 'events {}\nhttp { include %s; }\n' "$1" > "$STATE_DIR/nginx-test.conf"
    nginx -t -c "$STATE_DIR/nginx-test.conf"
}

cat <<EOF > "$NGINX_CONFIG.setup-tmp"
server {
    listen 80;
    server_name $DOMAIN;

    location /.well-known/acme-challenge/ {
        root $ACME_ROOT;
    }
}
EOF
validate_nginx_candidate "$NGINX_CONFIG.setup-tmp"
mv -f "$NGINX_CONFIG.setup-tmp" "$NGINX_CONFIG"

ln -sf "$NGINX_CONFIG" /etc/nginx/sites-enabled/
nginx -t
systemctl enable nginx --now
systemctl reload nginx

STAGE="challenge webroot verification"
ACME_PROBE=$(mktemp "$ACME_CHALLENGE_DIR/dn-setup-XXXXXXXX")
printf '%s\n' 'displaynetworks-acme-probe' > "$ACME_PROBE"
chmod 644 "$ACME_PROBE"
if ! response=$(curl --noproxy '*' -fsS --connect-timeout 5 --max-time 10 \
    --resolve "$DOMAIN:80:127.0.0.1" "http://$DOMAIN/.well-known/acme-challenge/${ACME_PROBE##*/}"); then
    echo "Error: nginx cannot serve the ACME challenge from $ACME_CHALLENGE_DIR." >&2
    exit 1
fi
if [[ "$response" != 'displaynetworks-acme-probe' ]]; then
    echo "Error: nginx returned an unexpected response for the ACME challenge." >&2
    exit 1
fi
rm -f -- "$ACME_PROBE"
ACME_PROBE=""

show_progress
STAGE="certificate issuance"
(
    umask 022
    certbot certonly --webroot -w "$ACME_ROOT" -d "$DOMAIN" --non-interactive --agree-tos --keep-until-expiring -m "$APP_ADMIN_LOGIN_EMAIL"
)

cat <<EOF > "$NGINX_CONFIG.setup-tmp"
server {
    listen 80;
    server_name $DOMAIN;

    location /.well-known/acme-challenge/ {
        root $ACME_ROOT;
    }

    return 301 https://\$host\$request_uri;
}

server {
    listen 443 ssl;
    server_name $DOMAIN;

    ssl_certificate /etc/letsencrypt/live/$DOMAIN/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$DOMAIN/privkey.pem;

    root $APP_DIR/dist/public/browser;
    index index.html;

    location ~ ^/(?![_])([a-zA-Z0-9\-]+)$ {
        add_header Last-Modified \$date_gmt;
        add_header Cache-Control 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0';
        if_modified_since off;
        expires off;
        etag off;
        rewrite ^/([a-zA-Z0-9\-]+)$ /_view/index.html?name=\$1 break;
    }

    location / {
        try_files \$uri \$uri/ /index.html;
    }

    location /_api {
        add_header Last-Modified \$date_gmt;
        add_header Cache-Control 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0';
        if_modified_since off;
        expires off;
        etag off;
        proxy_pass http://localhost:3000;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }

    location /_ws {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 3600;
        proxy_send_timeout 3600;
    }

    location /_view/ {
        alias $APP_DIR/dist/public/browser/_view/;
        add_header Last-Modified \$date_gmt;
        add_header Cache-Control 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0';
        if_modified_since off;
        expires off;
        etag off;
        index index.html;
        try_files \$uri \$uri/ =404;
    }

    location = /_view {
        return 301 /_view/;
    }
}
EOF

validate_nginx_candidate "$NGINX_CONFIG.setup-tmp"
mv -f "$NGINX_CONFIG.setup-tmp" "$NGINX_CONFIG"
nginx -t
systemctl reload nginx
save_marker nginx.done
else
    nginx -t
    systemctl enable nginx --now
    systemctl reload nginx
fi

show_progress
STAGE="system services"
apt_install cron
systemctl enable cron --now 

apt_install fail2ban

if [[ ! -f "$STATE_DIR/fail2ban.intent" &&
      ( -e /etc/fail2ban/jail.d/displaynetworks.local || -L /etc/fail2ban/jail.d/displaynetworks.local ) ]]; then
    echo "Error: Display Networks fail2ban configuration already exists." >&2
    exit 1
fi
save_marker fail2ban.intent
cat <<EOF > /etc/fail2ban/jail.d/displaynetworks.local.setup-tmp
[nginx-http-auth]
enabled = true
port = http,https
logpath = /var/log/nginx/error.log
maxretry = 3
bantime = 3600
[nginx-botsearch]
enabled = true
port = http,https
logpath = /var/log/nginx/access.log
maxretry = 5
bantime = 7200
EOF
mv -f /etc/fail2ban/jail.d/displaynetworks.local.setup-tmp /etc/fail2ban/jail.d/displaynetworks.local

systemctl restart fail2ban

apt_install logrotate

if [[ ! -e /etc/logrotate.d/nginx || -f "$STATE_DIR/logrotate.intent" ]]; then
save_marker logrotate.intent
cat <<EOF > /etc/logrotate.d/nginx.setup-tmp
/var/log/nginx/*.log {
    daily
    missingok
    rotate 14
    compress
    delaycompress
    notifempty
    create 0640 www-data adm
    sharedscripts
    postrotate
        if [ -f /var/run/nginx.pid ]; then
            kill -USR1 \$(cat /var/run/nginx.pid)
        fi
    endscript
}
EOF
mv -f /etc/logrotate.d/nginx.setup-tmp /etc/logrotate.d/nginx
fi

show_progress
STAGE="application configuration"
if [[ -e "$APP_DIR/.env-prod" ]]; then
    if ! cmp -s "$STATE_DIR/config" "$APP_DIR/.env-prod"; then
        echo "Error: existing application configuration differs from saved setup state." >&2
        exit 1
    fi
else
    install -m 600 "$STATE_DIR/config" "$APP_DIR/.env-prod.tmp"
    mv -f "$APP_DIR/.env-prod.tmp" "$APP_DIR/.env-prod"
fi

show_progress
STAGE="application account"
apt_install sudo
if [[ ! -f "$STATE_DIR/user.intent" ]]; then
    if id "$APP_USER" >/dev/null 2>&1; then
        echo "Error: application user already exists; refusing to alter it." >&2
        exit 1
    fi
    save_marker user.intent
fi
if ! id "$APP_USER" >/dev/null 2>&1; then
    if [[ -f "$STATE_DIR/user.done" ]]; then
        echo "Error: the setup application user no longer exists." >&2
        exit 1
    fi
    useradd -m -s /bin/bash "$APP_USER"
fi
APP_UID=$(id -u "$APP_USER")
APP_GROUP=$(id -gn "$APP_USER")
if [[ -f "$STATE_DIR/user.uid" ]]; then
    if [[ $(<"$STATE_DIR/user.uid") != "$APP_UID" ]]; then
        echo "Error: the application user identity has changed." >&2
        exit 1
    fi
else
    printf '%s\n' "$APP_UID" > "$STATE_DIR/user.uid.tmp"
    mv -f "$STATE_DIR/user.uid.tmp" "$STATE_DIR/user.uid"
fi
if [[ ! -f "$STATE_DIR/user.done" ]]; then
    echo "$APP_USER:$APP_PASSWORD" | chpasswd
    save_marker user.done
fi
chown "$APP_USER":"$APP_GROUP" "$APP_DIR" "$APP_DIR/.env-prod"

show_progress
STAGE="application deployment"
if [[ ! -f "$STATE_DIR/release.done" ]]; then
if [[ ! -f "$STATE_DIR/release.zip" ]]; then
    wget -O "$STATE_DIR/release.zip.tmp" https://github.com/webitupdotbiz/displaynetworks/releases/download/v2.0.3rc/displaynetworks.zip
    unzip -tq "$STATE_DIR/release.zip.tmp" >/dev/null
    mv -f "$STATE_DIR/release.zip.tmp" "$STATE_DIR/release.zip"
fi
python3 - "$STATE_DIR/release.zip" <<'PY'
import stat
import sys
import zipfile
from pathlib import PurePosixPath

with zipfile.ZipFile(sys.argv[1]) as archive:
    for item in archive.infolist():
        path = PurePosixPath(item.filename)
        if (path.is_absolute() or '..' in path.parts or not path.parts or
                path.parts[0] in ('data', '.env-prod') or
                path.parts[0].startswith('.setup') or
                stat.S_ISLNK(item.external_attr >> 16)):
            raise ValueError(f'Unsafe release archive entry: {item.filename}')
    bad = archive.testzip()
    if bad:
        raise ValueError(f'Corrupt release archive entry: {bad}')
PY
release_hash=$(sha256sum "$STATE_DIR/release.zip")
release_hash=${release_hash%% *}
if [[ -f "$STATE_DIR/release.sha256" ]]; then
    [[ $(<"$STATE_DIR/release.sha256") == "$release_hash" ]] || {
        echo "Error: saved release archive has changed." >&2
        exit 1
    }
else
    printf '%s\n' "$release_hash" > "$STATE_DIR/release.sha256.tmp"
    mv -f "$STATE_DIR/release.sha256.tmp" "$STATE_DIR/release.sha256"
fi
install -o "$APP_USER" -g "$APP_GROUP" -m 600 "$STATE_DIR/release.zip" "$APP_DIR/.setup-release.zip"
sudo -i -u "$APP_USER" APP_DIR="$APP_DIR" bash 9>&- << 'EOF'
set -eo pipefail
cd "$APP_DIR"
umask 022
if [[ ! -s "$HOME/.nvm/nvm.sh" ]]; then
for attempt in 1 2 3; do
    if curl -6 -fsSL --retry 2 --retry-delay 2 https://raw.githubusercontent.com/nvm-sh/nvm/HEAD/install.sh | bash; then
        break
    fi
    if curl -4 -fsSL --retry 2 --retry-delay 2 https://raw.githubusercontent.com/nvm-sh/nvm/HEAD/install.sh | bash; then
        break
    fi
    if (( attempt == 3 )); then
        echo "Error: failed to fetch nvm installer over IPv6 or IPv4." >&2
        exit 1
    fi
    sleep 3
done
fi

export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
[ -s "$NVM_DIR/bash_completion" ] && . "$NVM_DIR/bash_completion"

unzip -o .setup-release.zip

if [ ! -f dist/server/store.js ] ||
   ! grep -q 'displaynetworks-lowdb-v2' sys/restore.sh ||
   ! grep -q 'displaynetworks-lowdb-v2' sys/backup.sh ||
   [ ! -f sys/load-env.sh ]; then
    echo "Error: the latest release does not support lowdb setup and backups. Publish a compatible release first." >&2
    exit 1
fi

nvm install
nvm use

npm ci --omit=dev
EOF
save_marker release.done
rm -f "$APP_DIR/.setup-release.zip"
fi

STAGE="database initialization"
if [[ -e "$APP_DIR/data/displaynetworks.json" ]]; then
    echo "Error: existing lowdb 7 JSON data is not supported; fresh installations only." >&2
    exit 1
fi
DATABASE="$APP_DIR/data/displaynetworks.jsonl"
STAGED_DATABASE="$APP_DIR/data/.setup-database.jsonl"
if [[ ! -f "$STATE_DIR/database.done" ]]; then
    if [[ ! -f "$STATE_DIR/database.sha256" ]]; then
        if [[ -e "$DATABASE" ]]; then
            echo "Error: existing database has no setup provenance." >&2
            exit 1
        fi
        mkdir -p "$APP_DIR/data"
        chown "$APP_USER":"$APP_GROUP" "$APP_DIR/data"
        rm -f "$STAGED_DATABASE"
        if [[ "$MODE" != fresh ]]; then
            install -o "$APP_USER" -g "$APP_GROUP" -m 600 "$STATE_DIR/backup.zip" "$APP_DIR/.setup-backup.zip"
        fi
        sudo -i -u "$APP_USER" APP_DIR="$APP_DIR" MODE="$MODE" STAGED_DATABASE="$STAGED_DATABASE" bash 9>&- <<'EOF'
set -e
cd "$APP_DIR"
umask 077
export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"
nvm use
if [[ "$MODE" != fresh ]]; then
    unzip -p .setup-backup.zip database.jsonl > "$STAGED_DATABASE"
    test -s "$STAGED_DATABASE"
fi
LOWDB_PATH="$STAGED_DATABASE" NODE_ENV=production node --input-type=module -e "
    import dotenv from 'dotenv';
    import { initializeStore } from './dist/server/store.js';
    dotenv.config({ path: '.env-prod' });
    await initializeStore();
"
EOF
        hash=$(sha256sum "$STAGED_DATABASE")
        printf '%s\n' "${hash%% *}" > "$STATE_DIR/database.sha256.tmp"
        mv -f "$STATE_DIR/database.sha256.tmp" "$STATE_DIR/database.sha256"
    fi
    if [[ ! -f "$STAGED_DATABASE" ]]; then
        echo "Error: staged database is missing; inspect setup state manually." >&2
        exit 1
    fi
    hash=$(sha256sum "$STAGED_DATABASE")
    if [[ "${hash%% *}" != "$(<"$STATE_DIR/database.sha256")" ]]; then
        echo "Error: staged database changed; inspect setup state manually." >&2
        exit 1
    fi
    if [[ ! -e "$DATABASE" ]]; then
        ln "$STAGED_DATABASE" "$DATABASE"
    elif ! cmp -s "$STAGED_DATABASE" "$DATABASE"; then
        echo "Error: existing database differs from staged setup database." >&2
        exit 1
    fi
    save_marker database.done
    rm -f "$STAGED_DATABASE" "$APP_DIR/.setup-backup.zip"
elif [[ ! -s "$DATABASE" ]]; then
    echo "Error: setup database is missing or empty." >&2
    exit 1
fi
rm -f "$STAGED_DATABASE" "$APP_DIR/.setup-backup.zip"

STAGE="application service"
sudo -i -u "$APP_USER" APP_DIR="$APP_DIR" PORT="$PORT" BACKUP_FREQUENCY="$BACKUP_FREQUENCY" bash 9>&- << 'EOF'
set -e
cd "$APP_DIR"
umask 077
export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"
nvm use
cat <<EOC > pm2.config.cjs
module.exports = {
  apps: [
    {
      name: "displaynetworks",
      script: "dist/server/app.js",
      cwd: "$APP_DIR",
      env: {
        NODE_ENV: "production",
        PORT: $PORT,
      }
    }
  ]
};
EOC

if ! command -v pm2 >/dev/null; then
    npm install -g pm2
fi

trap 'rm -f -- .setup-pm2.json' EXIT
if ! pm2 ping; then
    echo "Error: unable to start or connect to PM2." >&2
    exit 1
fi
if ! pm2 --silent jlist > .setup-pm2.json; then
    echo "Error: unable to query PM2 processes." >&2
    exit 1
fi
PM2_ACTION=$(node --input-type=module - "$APP_DIR" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
const content = fs.readFileSync('.setup-pm2.json', 'utf8');
let list;
try {
  list = JSON.parse(content);
} catch (error) {
  if (!(error instanceof SyntaxError)) throw error;
  throw new Error('PM2 returned an invalid JSON process list', { cause: error });
}
if (!Array.isArray(list)) throw new Error('PM2 process list is not an array');
const processes = list.filter(entry => entry && entry.name === 'displaynetworks');
if (processes.length > 1 || processes.some(entry =>
    !entry.pm2_env || entry.pm2_env.pm_cwd !== process.argv[2] ||
    entry.pm2_env.pm_exec_path !== path.join(process.argv[2], 'dist/server/app.js'))) {
  throw new Error('Conflicting PM2 process already exists');
}
console.log(processes.length ? 'restart' : 'start');
JS
)
rm -f .setup-pm2.json
if [[ "$PM2_ACTION" == start ]]; then
    pm2 start pm2.config.cjs
else
    pm2 restart displaynetworks --update-env
fi
pm2 save

NEW_JOB="$BACKUP_FREQUENCY /bin/bash $APP_DIR/sys/backup.sh"
if ! crontab -l > .setup-crontab 2> .setup-crontab-error; then
    grep -q '^no crontab for ' .setup-crontab-error || {
        cat .setup-crontab-error >&2
        exit 1
    }
fi
sed '/ # displaynetworks-setup$/d' .setup-crontab > .setup-crontab-new
printf '%s # displaynetworks-setup\n' "$NEW_JOB" >> .setup-crontab-new
crontab .setup-crontab-new
rm -f .setup-crontab .setup-crontab-new .setup-crontab-error

EOF

PM2_BIN=$(sudo -i -u "$APP_USER" APP_DIR="$APP_DIR" bash 9>&- <<'EOF'
set -e
export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"
cd "$APP_DIR"
nvm use >/dev/null
if ! command -v pm2; then
    echo "Error: PM2 was not found after loading the application Node version." >&2
    exit 1
fi
EOF
)
APP_HOME=$(getent passwd "$APP_USER" | cut -d: -f6)
env PATH="$(dirname "$PM2_BIN"):$PATH" "$PM2_BIN" startup systemd -u "$APP_USER" --hp "$APP_HOME" 9>&-

show_progress
chmod 755 "$APP_DIR"
chmod -R o+rX "$APP_DIR/dist/public/browser"
chgrp -R www-data "$APP_DIR/dist/public/browser"

for command in backup restore update; do
    target="/usr/local/bin/dn$command"
    source="$APP_DIR/sys/$command.sh"
    if [[ -L "$target" && $(readlink "$target") == "$source" ]]; then
        continue
    fi
    if [[ -e "$target" || -L "$target" ]]; then
        echo "Error: $target already exists and is not owned by this installation." >&2
        exit 1
    fi
    ln -s "$source" "$target"
done

show_progress
STAGE="automatic updates"
apt_install unattended-upgrades apt-listchanges apt-config-auto-update

DISTRO_CODENAME=$(source /etc/os-release && echo "$VERSION_CODENAME")
if [[ ! -f "$STATE_DIR/updates.intent" &&
      ( -e /etc/apt/apt.conf.d/52displaynetworks-unattended-upgrades ||
        -L /etc/apt/apt.conf.d/52displaynetworks-unattended-upgrades ||
        -e /etc/apt/apt.conf.d/21displaynetworks-auto-upgrades ||
        -L /etc/apt/apt.conf.d/21displaynetworks-auto-upgrades ) ]]; then
    echo "Error: Display Networks automatic update configuration already exists." >&2
    exit 1
fi
save_marker updates.intent
cat <<EOF > /etc/apt/apt.conf.d/52displaynetworks-unattended-upgrades.setup-tmp
Unattended-Upgrade::Origins-Pattern {
    "origin=Debian,codename=$DISTRO_CODENAME,label=Debian";
    "o=Debian,n=$DISTRO_CODENAME,l=Debian-Security";
};

Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "02:00";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
EOF
mv -f /etc/apt/apt.conf.d/52displaynetworks-unattended-upgrades.setup-tmp /etc/apt/apt.conf.d/52displaynetworks-unattended-upgrades

cat <<EOF > /etc/apt/apt.conf.d/21displaynetworks-auto-upgrades.setup-tmp
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Download-Upgradeable-Packages "1";
APT::Periodic::AutocleanInterval "7";
APT::Periodic::Unattended-Upgrade "1";
EOF
mv -f /etc/apt/apt.conf.d/21displaynetworks-auto-upgrades.setup-tmp /etc/apt/apt.conf.d/21displaynetworks-auto-upgrades

STAGE="service verification"
nginx -t
systemctl is-active --quiet nginx
healthy=false
for attempt in {1..10}; do
    status=$(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' --max-time 3 \
        --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/_api/users") || status=""
    if [[ "$status" == 403 ]]; then
        healthy=true
        break
    fi
    sleep 2
done
if [[ "$healthy" != true ]]; then
    echo "Error: HTTPS application health check failed (HTTP ${status:-unavailable})." >&2
    exit 1
fi
save_marker complete
stop_progress
printf "\r\033[K\033[32m[========================================]\033[0m 100%%\n\n" >&3

# Restore standard outputs for final display
exec 1>&3 2>&4

echo "[----------------------------------------]"
echo "    Display Networks Server is Ready"
echo "[----------------------------------------]"
echo ""
echo "    Log in at https://$DOMAIN"
echo ""
echo "[----------------------------------------]"
