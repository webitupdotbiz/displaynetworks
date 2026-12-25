#!/bin/bash
set -euo pipefail

exec 3>&1 4>&2 5<&0

APP_DIR=/var/www/displaynetworks
TARGET_CLEANUP_DIR=""
SUDOERS_FILE=""
ERR_LOG="/tmp/dn_error.log"
PROGRESS_PID=""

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
    if [[ -n "$SUDOERS_FILE" && -f "$SUDOERS_FILE" ]]; then
        rm -f "$SUDOERS_FILE"
    fi
    if [[ -n "$TARGET_CLEANUP_DIR" && -d "$TARGET_CLEANUP_DIR" ]]; then
        rm -rf "$TARGET_CLEANUP_DIR"
    fi
    if [[ $exit_code -ne 0 ]]; then
        exec 1>&3 2>&4 2>/dev/null || true
        printf "\n\033[31mUnable to download an application dependency.\033[0m\n"
    fi
}

trap 'cleanup' EXIT

check_apt_update() {
  if DEBIAN_FRONTEND=noninteractive apt-get -qq update >/dev/null 2>&1; then
    return 0
  fi

  # Clear stale lists and cached archives only if the first update fails
  rm -rf /var/lib/apt/lists/*
  apt-get clean
  DEBIAN_FRONTEND=noninteractive apt-get -qq update >/dev/null 2>&1
}

# Resilient wrapper for apt package installation to handle CDN/network drops
apt_install() {
    local retries=3
    local count=0
    local delay=3

    until DEBIAN_FRONTEND=noninteractive apt-get install -y --fix-missing "$@"; do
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

if [[ -f "$APP_DIR/.env-prod" ]]; then
    echo "Error: .env-prod already exists in $APP_DIR."
    echo "This script is designed for a fresh installation and should only be run once."
    exit 1
fi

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
}

show_progress() {
    CURRENT_STEP=$((CURRENT_STEP + 1))
    draw_progress "${1:-Installing server}"
}

start_progress() {
    if [[ -t 3 ]]; then
        (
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
check_apt_update
show_progress "Package updates checked"
stop_progress
printf '\n' >&3

if [ "$RECOVER" = true ]; then
    ask_var "BACKUP_TYPE" "rclone type" "ftp"
    ask_var "BACKUP_HOST" "Backup Host" ""
    ask_var "BACKUP_USER" "Backup User" ""
    ask_var "BACKUP_PASSWORD" "Backup Password" ""

    draw_progress "Installing recovery dependencies"
    start_progress
    DEBIAN_FRONTEND=noninteractive apt-get -qq -o=Dpkg::Use-Pty=0 install -y --fix-missing gnupg curl zip unzip rclone python3 >/dev/null 2>&1

    show_progress "Finding latest backup"
    TARGET_CLEANUP_DIR=$(mktemp -d)

    OBSCURED_PASS=$(rclone obscure "$BACKUP_PASSWORD" 2>/dev/null) || {
        echo "error: failed to process backup password." >&2
        exit 1
    }

    export RCLONE_CONFIG_MYREMOTE_TYPE="$BACKUP_TYPE"
    export RCLONE_CONFIG_MYREMOTE_HOST="$BACKUP_HOST"
    export RCLONE_CONFIG_MYREMOTE_USER="$BACKUP_USER"
    export RCLONE_CONFIG_MYREMOTE_PASS="$OBSCURED_PASS"

    RAW_BACKUPS=$(rclone --config /dev/null lsf "myremote:" --include "backup_*.zip" --files-only 2>/dev/null) || {
        echo "error: failed to reach remote backup storage." >&2
        exit 1
    }

    LATEST_BACKUP=$(printf '%s\n' "$RAW_BACKUPS" | sort -r | head -n 1)

    if [ -z "$LATEST_BACKUP" ]; then
        echo "error: no backups found on remote." >&2
        exit 1
    fi

    show_progress "Downloading backup"
    rclone --config /dev/null copy "myremote:$LATEST_BACKUP" "$TARGET_CLEANUP_DIR" -q >/dev/null 2>&1 || {
        echo "error: failed to download backup." >&2
        exit 1
    }
    show_progress "Validating backup"
    if ! unzip -tq "$TARGET_CLEANUP_DIR/$LATEST_BACKUP" >/dev/null 2>&1 ||
       ! unzip -p "$TARGET_CLEANUP_DIR/$LATEST_BACKUP" format.txt 2>/dev/null | grep -qx 'displaynetworks-lowdb-v2' ||
       ! unzip -p "$TARGET_CLEANUP_DIR/$LATEST_BACKUP" app.env 2>/dev/null > "$TARGET_CLEANUP_DIR/app.env"; then
        echo "error: invalid or unsupported lowdb backup archive." >&2
        exit 1
    fi
    python3 - "$TARGET_CLEANUP_DIR/app.env" "$TARGET_CLEANUP_DIR/env-values" <<'PY'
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
    done < "$TARGET_CLEANUP_DIR/env-values"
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

# Redirect standard output and capture stderr to error log
exec 1>/dev/null 2>"$ERR_LOG"

show_progress
check_domain_ip "$DOMAIN"

show_progress
mkdir -p "$APP_DIR"

show_progress
apt_install gnupg curl python3 zip unzip wget rclone

show_progress
mkdir -p /var/www/html
chown -R www-data:www-data /var/www/html
chmod -R 755 /var/www/html

apt_install build-essential libssl-dev nginx certbot python3-certbot-nginx
show_progress

NGINX_CONFIG="/etc/nginx/sites-available/$DOMAIN"

cat <<EOF > "$NGINX_CONFIG"
server {
    listen 80;
    server_name $DOMAIN;

    location /.well-known/acme-challenge/ {
        root /var/www/html;
    }
}
EOF

ln -sf "$NGINX_CONFIG" /etc/nginx/sites-enabled/
rm -f /etc/nginx/sites-enabled/default

systemctl reload nginx

rm -rf /etc/letsencrypt/accounts/acme-v02.api.letsencrypt.org/directory/*
certbot register --agree-tos --non-interactive -m "$APP_ADMIN_LOGIN_EMAIL" || true
sleep 3

show_progress
certbot certonly --webroot -w /var/www/html -d "$DOMAIN" --non-interactive --agree-tos -m "$APP_ADMIN_LOGIN_EMAIL"

cat <<EOF > "$NGINX_CONFIG"
server {
    listen 80;
    server_name $DOMAIN;

    location /.well-known/acme-challenge/ {
        root /var/www/html;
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

systemctl reload nginx

show_progress
apt_install cron
systemctl enable cron --now 

apt_install fail2ban

cat <<EOF > /etc/fail2ban/jail.local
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

systemctl restart fail2ban

apt_install logrotate

cat <<EOF > /etc/logrotate.d/nginx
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

show_progress
umask 077
python3 - "$APP_DIR/.env-prod" <<'PY'
import os
import sys

keys = (
    'PORT', 'DOMAIN', 'TOKEN_SECRET', 'REFRESH_TOKEN_SECRET',
    'APP_ADMIN_LOGIN_EMAIL', 'APP_ADMIN_LOGIN_PASSWORD', 'APP_USER', 'APP_PASSWORD',
    'LOWDB_PATH', 'SEND_EMAIL_HOST', 'SEND_EMAIL_PORT', 'SEND_EMAIL_NAME',
    'SEND_EMAIL_ADDRESS', 'SEND_EMAIL_PASSWORD', 'BACKUP_TYPE', 'BACKUP_HOST',
    'BACKUP_USER', 'BACKUP_PASSWORD', 'BACKUP_FREQUENCY', 'BACKUP_RETENTION',
)
values = [(key, os.environ[key]) for key in keys]
for key, value in values:
    if any(part in value for part in ('"', '\n', '\r', '\\n', '\\r')):
        raise ValueError(f'{key} contains characters unsupported by the environment file')
with open(sys.argv[1], 'x', encoding='utf-8') as output:
    for key, value in values:
        output.write(f'{key}="{value}"\n')
PY
umask 022

show_progress
useradd -m -s /bin/bash "$APP_USER" || true
echo "$APP_USER:$APP_PASSWORD" | chpasswd

apt_install sudo
mkdir -p /etc/sudoers.d

SUDOERS_FILE="/etc/sudoers.d/$APP_USER"
cat <<EOF > "$SUDOERS_FILE"
$APP_USER ALL=(ALL) NOPASSWD: ALL
EOF

chown -R "$APP_USER":"$APP_USER" "$APP_DIR"

if [ "$RECOVER" = true ]; then
  chown -R "$APP_USER":"$APP_USER" "$TARGET_CLEANUP_DIR"
fi

show_progress
sudo -i -u "$APP_USER" APP_DIR="$APP_DIR" PORT="$PORT" BACKUP_FREQUENCY="$BACKUP_FREQUENCY" APP_USER="$APP_USER" RECOVER="$RECOVER" RESTORE="$RESTORE" TARGET_CLEANUP_DIR="$TARGET_CLEANUP_DIR" LATEST_BACKUP="${LATEST_BACKUP:-}" bash << 'EOF'
set -e

cd "$APP_DIR"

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

export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
[ -s "$NVM_DIR/bash_completion" ] && . "$NVM_DIR/bash_completion"

LATEST_ZIP_URL=https://github.com/webitupdotbiz/displaynetworks/releases/download/v2.0.2/displaynetworks.zip
wget -O app.zip "$LATEST_ZIP_URL"
unzip -o app.zip
rm -f app.zip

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

if [ -e "$APP_DIR/data/displaynetworks.json" ]; then
    echo "Error: existing lowdb 7 JSON data is not supported; fresh installations only." >&2
    exit 1
fi

if [ "$RECOVER" = true ]; then
    bash sys/restore.sh --offline -file "$TARGET_CLEANUP_DIR/$LATEST_BACKUP"
elif [ "$RESTORE" = true ]; then
    bash sys/restore.sh --offline -latest
else
    if [ -e "$APP_DIR/data/displaynetworks.jsonl" ]; then
        echo "Error: lowdb data already exists; refusing to overwrite or reuse it during fresh installation." >&2
        exit 1
    fi
    NODE_ENV=production node --input-type=module -e "
      import 'dotenv/config';
      import dotenv from 'dotenv';
      import { initializeStore } from './dist/server/store.js';
      dotenv.config({ path: '.env-prod' });
      await initializeStore();
    "
fi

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

npm install -g pm2

pm2 start pm2.config.cjs
pm2 save

sudo env PATH="$PATH:$NVM_BIN" "$NVM_BIN/pm2" startup systemd -u "$APP_USER" --hp "/home/$APP_USER"

NEW_JOB="$BACKUP_FREQUENCY /bin/bash $APP_DIR/sys/backup.sh"
(crontab -l 2>/dev/null | grep -v "sys/backup.sh" || true; echo "$NEW_JOB") | crontab -

EOF

rm -f "$SUDOERS_FILE"
SUDOERS_FILE=""

show_progress
chmod -R o+r "$APP_DIR/dist/public/browser"
chgrp -R www-data "$APP_DIR/dist/public/browser"

ln -sf $APP_DIR/sys/backup.sh /usr/local/bin/dnbackup
ln -sf $APP_DIR/sys/restore.sh /usr/local/bin/dnrestore
ln -sf $APP_DIR/sys/update.sh /usr/local/bin/dnupdate

show_progress
apt_install unattended-upgrades apt-listchanges apt-config-auto-update
dpkg-reconfigure --frontend noninteractive unattended-upgrades

DISTRO_CODENAME=$(source /etc/os-release && echo "$VERSION_CODENAME")
cat <<EOF > /etc/apt/apt.conf.d/50unattended-upgrades
Unattended-Upgrade::Origins-Pattern {
    "origin=Debian,codename=$DISTRO_CODENAME,label=Debian";
    "o=Debian,n=$DISTRO_CODENAME,l=Debian-Security";
};

Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "02:00";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
EOF

cat <<EOF > /etc/apt/apt.conf.d/20auto-upgrades
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Download-Upgradeable-Packages "1";
APT::Periodic::AutocleanInterval "7";
APT::Periodic::Unattended-Upgrade "1";
EOF

rm -f "$ERR_LOG"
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
