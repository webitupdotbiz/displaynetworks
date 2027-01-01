#!/bin/bash
set -euo pipefail

exec 3>&1 4>&2 5<&0

STATE_DIR=/var/lib/displaynetworks-display-setup
RECOVERY_URL=https://github.com/webitupdotbiz/displaynetworks/releases/download/v2.0.3rf/displaynetworks-display.tar.gz
ERR_LOG="$STATE_DIR/error.log"
DNWHOME=/usr/share/displaynetworks
PROXY_CACHE_DIR=/var/cache/displaynetworks-proxy
BOOT_ID_FILE=/proc/sys/kernel/random/boot_id
PROGRESS_PID=""
TEMP_FILE=""
STAGE="initialization"
LOG_READY=false
CURRENT_PERCENT=0
RESUMING=false

stop_progress() {
    if [[ -n "$PROGRESS_PID" ]]; then
        kill "$PROGRESS_PID" 2>/dev/null || true
        wait "$PROGRESS_PID" 2>/dev/null || true
        PROGRESS_PID=""
    fi
}

cleanup() {
    local exit_code=$?
    trap - EXIT
    stop_progress
    if [[ -n "$TEMP_FILE" ]]; then
        rm -f -- "$TEMP_FILE"
    fi
    if (( exit_code != 0 )); then
        exec 1>&3 2>&4
        printf '\nSetup failed during %s (exit %s).\n' "$STAGE" "$exit_code" >&2
        if [[ "$LOG_READY" == true ]]; then
            printf 'See %s for details. Correct the problem and rerun the same command.\n' "$ERR_LOG" >&2
        fi
    fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

draw_progress() {
    local percent=$CURRENT_PERCENT
    (( percent < 100 )) || percent=99
    local filled=$((percent * 40 / 100))
    local empty=$((40 - filled))
    printf '\r\033[K\033[32m[%.*s%.*s]\033[0m %3d%%   %s' \
        "$filled" '========================================' \
        "$empty" '                                        ' "$percent" "$1" >&3
}

show_progress() {
    CURRENT_PERCENT=$((CURRENT_PERCENT + 5))
    draw_progress "$1"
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

ask_var() {
    local name=$1 prompt=$2 default=$3 input=""
    [[ -z "${!name:-}" ]] || return 0
    while [[ -z "$input" ]]; do
        if [[ -n "$default" ]]; then
            read -r -p "$prompt [$default]: " input <&5
            input=${input:-$default}
        else
            read -r -p "$prompt (Required): " input <&5
        fi
        [[ -n "$input" ]] || echo "Error: This field cannot be empty." >&4
    done
    printf -v "$name" '%s' "$input"
}

save_marker() {
    : > "$STATE_DIR/$1.tmp"
    mv -f -- "$STATE_DIR/$1.tmp" "$STATE_DIR/$1"
}

to_proxy_url() {
    local raw_url=$1
    if [[ "$raw_url" =~ ^http://127\.0\.0\.1(:80)?/p/ ]]; then
        printf '%s\n' "$raw_url"
        return 0
    fi
    python3 - "$raw_url" <<'PY'
import sys
from urllib.parse import urlparse

parsed = urlparse(sys.argv[1])
if parsed.scheme not in ("http", "https") or not parsed.netloc:
    raise SystemExit(1)
host = parsed.hostname.lower()
port = f":{parsed.port}" if parsed.port else ""
path = parsed.path or "/"
query = f"?{parsed.query}" if parsed.query else ""
print(f"http://127.0.0.1/p/{parsed.scheme}/{host}{port}{path}{query}")
PY
}

check_apt_update() {
    local lists_dir=/var/lib/apt/lists
    local update_log="$STATE_DIR/apt-update.log"
    local line path name
    local parse_error='^E: Unable to parse package file (.+) \([0-9]+\)$'
    if apt-get -qq update >"$update_log" 2>&1; then
        cat "$update_log" >>"$ERR_LOG"
        rm -f -- "$update_log"
        return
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
    apt-get -qq update >>"$ERR_LOG" 2>&1
}

apt_install() {
    local attempt
    for attempt in 1 2 3; do
        if apt-get install "${APT_FLAGS[@]}" "$@"; then
            return 0
        fi
        echo "APT install failed for $* (attempt $attempt/3)." >&2
        if (( attempt < 3 )); then
            sleep 3
        fi
    done
    return 1
}

# Add missing components without changing unrelated repository options or comments.
update_sources() {
    local file=$1 kind=$2
    [[ ! -L "$file" ]] || { echo "Refusing symlinked APT source: $file" >&2; return 1; }
    [[ -f "$file" ]] || return 0
    TEMP_FILE=$(mktemp "${file}.setup.XXXXXXXX")
    awk -v kind="$kind" '
        {
            line = $0
            content = line
            comment = ""
            if (index(content, "#")) {
                comment = substr(content, index(content, "#"))
                content = substr(content, 1, index(content, "#") - 1)
            }
            if ((kind == "deb" && content ~ /^[[:space:]]*deb(-src)?[[:space:]]/) ||
                (kind == "sources" && content ~ /^[[:space:]]*Components:[[:space:]]/)) {
                count = split(content, fields, /[[:space:]]+/)
                main = contrib = nonfree = firmware = 0
                for (i = 1; i <= count; i++) {
                    if (fields[i] == "main") main = 1
                    if (fields[i] == "contrib") contrib = 1
                    if (fields[i] == "non-free") nonfree = 1
                    if (fields[i] == "non-free-firmware") firmware = 1
                }
                if (main && (!contrib || !nonfree || !firmware)) {
                    if (!contrib) content = content " contrib"
                    if (!nonfree) content = content " non-free"
                    if (!firmware) content = content " non-free-firmware"
                    if (comment != "") content = content " " comment
                    line = content
                }
            }
            print line
        }
    ' "$file" > "$TEMP_FILE"
    mv -f -- "$TEMP_FILE" "$file"
    TEMP_FILE=""
}

install_managed() {
    local name=$1 target=$2 mode=$3
    local candidate="$STATE_DIR/$name.candidate"
    if [[ ! -f "$STATE_DIR/$name.intent" && ( -e "$target" || -L "$target" ) ]]; then
        echo "Refusing to overwrite existing file: $target" >&2
        return 1
    fi
    if [[ -e "$target" || -L "$target" ]]; then
        if [[ -L "$target" || ! -f "$target" || $(stat -c '%u' "$target") != "$EUID" ]] ||
           ! cmp -s -- "$candidate" "$target"; then
            echo "Managed file differs from saved setup: $target" >&2
            return 1
        fi
    else
        save_marker "$name.intent"
        TEMP_FILE=$(mktemp "${target}.setup.XXXXXXXX")
        install -m "$mode" -- "$candidate" "$TEMP_FILE"
        mv -f -- "$TEMP_FILE" "$target"
        TEMP_FILE=""
    fi
    chmod "$mode" "$target"
}

is_raspberry_pi() {
    [[ -r /proc/device-tree/model ]] && grep -qi 'raspberry pi' /proc/device-tree/model
}

if [[ $(id -u) != 0 ]]; then
    echo "This script must be run as root" >&2
    exit 1
fi
if (( $# != 0 )); then
    echo "Error: setup-display2.sh does not accept arguments." >&2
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
    echo "Error: another display setup is running." >&2
    exit 1
fi
: >> "$ERR_LOG"
LOG_READY=true

if [[ -f "$STATE_DIR/complete" ]]; then
    current_boot_id=$(<"$BOOT_ID_FILE")
    if [[ -z "$current_boot_id" ]]; then
        echo "Error: unable to determine the current boot ID." >&2
        exit 1
    fi
    if [[ $(<"$STATE_DIR/complete") == "$current_boot_id" ]]; then
        STAGE="reboot"
        echo "Setup completed previously; retrying reboot." >&3
        reboot >>"$ERR_LOG" 2>&1
        exit 0
    fi
    echo "Error: display setup has already completed; refusing to reinstall." >&2
    exit 1
fi

if [[ -f "$STATE_DIR/config" ]]; then
    RESUMING=true
    supplied_user=${APP_USER:-}
    supplied_url=${BROWSER_URL:-}
    supplied_rotation=${ROTATION:-}
    mapfile -d '' -t saved < "$STATE_DIR/config"
    if (( ${#saved[@]} != 3 )); then
        echo "Error: invalid saved display setup configuration." >&2
        exit 1
    fi
    APP_USER=${saved[0]}
    BROWSER_URL=${saved[1]}
    ROTATION=${saved[2]}
    if ! cmp -s "$STATE_DIR/config" <(printf '%s\0' "$APP_USER" "$BROWSER_URL" "$ROTATION"); then
        echo "Error: invalid saved display setup configuration." >&2
        exit 1
    fi
    if [[ ( -n "$supplied_user" && "$supplied_user" != "$APP_USER" ) ||
          ( -n "$supplied_url" && "$supplied_url" != "$BROWSER_URL" ) ||
          ( -n "$supplied_rotation" && "$supplied_rotation" != "$ROTATION" ) ]]; then
        echo "Error: supplied values differ from the saved display setup configuration." >&2
        exit 1
    fi
else
    ask_var APP_USER "Enter application username" ""
    ask_var BROWSER_URL "Enter Kiosk target URL" "https://displaynet.works"
    ask_var ROTATION "Enter display rotation (normal, left, right, inverted)" "normal"
fi

if [[ ! "$APP_USER" =~ ^[^[:space:][:cntrl:]:]+$ || "$APP_USER" == -* || "$APP_USER" == root ]]; then
    echo "Error: invalid application username." >&2
    exit 1
fi
if [[ ! "$BROWSER_URL" =~ ^https?://[^/?#[:space:][:cntrl:]]+[^[:space:][:cntrl:]]*$ ]]; then
    echo "Error: kiosk URL must be an HTTP(S) URL without whitespace or control characters." >&2
    exit 1
fi
if [[ ! "$ROTATION" =~ ^(normal|left|right|inverted)$ ]]; then
    echo "Error: invalid display rotation." >&2
    exit 1
fi
if [[ ! -f "$STATE_DIR/config" ]]; then
    printf '%s\0' "$APP_USER" "$BROWSER_URL" "$ROTATION" > "$STATE_DIR/config.tmp"
    mv -f -- "$STATE_DIR/config.tmp" "$STATE_DIR/config"
fi

exec 1>>"$ERR_LOG" 2>&1
export DEBIAN_FRONTEND=noninteractive
APT_FLAGS=(-y --fix-missing -o Acquire::Retries=3
    -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confold")

if [[ "$RESUMING" == true ]]; then
    draw_progress "Resuming installation"
else
    draw_progress "Preparing display"
fi
start_progress

STAGE="application account"
if ! id "$APP_USER" >/dev/null 2>&1; then
    if [[ -f "$STATE_DIR/user.uid" ]]; then
        echo "Error: the setup application user no longer exists." >&2
        exit 1
    fi
    save_marker user.intent
    useradd -m -s /bin/bash "$APP_USER"
fi
APP_UID=$(id -u "$APP_USER")
if [[ ! "$APP_UID" =~ ^[0-9]+$ || "$APP_UID" == 0 ]]; then
    echo "Error: invalid application user identity." >&2
    exit 1
fi
if [[ -f "$STATE_DIR/user.uid" ]]; then
    [[ $(<"$STATE_DIR/user.uid") == "$APP_UID" ]] || {
        echo "Error: the application user identity has changed." >&2
        exit 1
    }
fi
account=$(getent passwd "$APP_USER")
IFS=: read -r account_name _ account_uid _ <<< "$account"
if [[ "$account_name" != "$APP_USER" || "$account_uid" != "$APP_UID" ]]; then
    echo "Error: the application account identity is invalid." >&2
    exit 1
fi
if [[ ! -f "$STATE_DIR/user.uid" ]]; then
    printf '%s\n' "$APP_UID" > "$STATE_DIR/user.uid.tmp"
    mv -f -- "$STATE_DIR/user.uid.tmp" "$STATE_DIR/user.uid"
fi
show_progress "Application account ready"

STAGE="package sources and updates"
update_sources /etc/apt/sources.list.d/debian.sources sources
update_sources /etc/apt/sources.list deb
check_apt_update
ARCHITECTURE=$(dpkg --print-architecture)
IS_RPI=false
if is_raspberry_pi; then
    IS_RPI=true
    APT_FLAGS+=(--no-install-recommends)
fi
if [[ "$ARCHITECTURE" == amd64 || "$ARCHITECTURE" == i386 ]]; then
    apt_install pciutils
fi
show_progress "Package updates checked"

STAGE="hardware detection"
PKGS=(curl tar gzip python3 python3-aiohttp xserver-xorg-core xserver-xorg-input-libinput x11-xserver-utils lightdm ca-certificates apt-listchanges unclutter )
if [[ "$IS_RPI" == false ]]; then
    PKGS+=(xorg firmware-linux-free firmware-misc-nonfree)
else
    PKGS+=(alsa-utils)
fi
if [[ "$ARCHITECTURE" == armhf ]]; then
    PKGS+=(chromium-browser)
    BROWSER=/usr/bin/chromium-browser
else
    PKGS+=(chromium)
    BROWSER=/usr/bin/chromium
fi
installed_packages=$(dpkg-query -W -f='${Package} ${db:Status-Status}\n')
PKGS+=(pulseaudio-utils)
if grep -qx 'pipewire-pulse installed' <<< "$installed_packages"; then
    PKGS+=(pipewire-pulse)
    if ! grep -Eq '^(wireplumber|pipewire-media-session|pipewire-media-session-pulseaudio) installed$' <<< "$installed_packages"; then
        PKGS+=(wireplumber)
    fi
elif [[ "$IS_RPI" == false ]]; then
    PKGS+=(pulseaudio)
fi
if [[ "$ARCHITECTURE" == amd64 || "$ARCHITECTURE" == i386 ]]; then
    PCI_DEVICES=$(lspci -nn)
    if grep -Eiq '(^|[^[:alnum:]])(AMD|ATI|Radeon)([^[:alnum:]]|$)' <<< "$PCI_DEVICES"; then
        PKGS+=(firmware-amd-graphics xserver-xorg-video-ati xserver-xorg-video-radeon
            xserver-xorg-video-amdgpu libgl1-mesa-dri)
    fi
    if grep -Eiq 'Intel' <<< "$PCI_DEVICES"; then
        PKGS+=(firmware-intel-misc intel-media-va-driver xserver-xorg-video-intel libgl1-mesa-dri)
    fi
    if grep -Eiq 'NVIDIA|Nouveau' <<< "$PCI_DEVICES"; then
        PKGS+=(xserver-xorg-video-nouveau)
    fi
fi
show_progress "Hardware detected"

STAGE="display packages"
package_count=0
package_progress_start=$CURRENT_PERCENT
# Reserve 60 percentage points for package installation.
for pkg in "${PKGS[@]}"; do
    draw_progress "Installing $pkg"
    apt_install "$pkg"
    package_count=$((package_count + 1))
    CURRENT_PERCENT=$((package_progress_start + package_count * 60 / ${#PKGS[@]}))
    draw_progress "Installed $pkg"
done

STAGE="graphical system"
if [[ "$IS_RPI" == false ]]; then
    update-initramfs -u
fi
systemctl set-default graphical.target
systemctl enable lightdm
show_progress "Graphical system configured"

STAGE="automatic updates"
apt_install unattended-upgrades apt-listchanges apt-config-auto-update
dpkg-reconfigure --frontend noninteractive unattended-upgrades
show_progress "Automatic updates configured"

STAGE="display session"
for directory in /etc/lightdm/lightdm.conf.d /etc/X11/xorg.conf.d /usr/share/xsessions /usr/local/bin "$DNWHOME"; do
    if [[ -L "$directory" ]]; then
        echo "Error: refusing symlinked setup directory: $directory" >&2
        exit 1
    fi
done
(umask 022; mkdir -p /etc/lightdm/lightdm.conf.d /etc/X11/xorg.conf.d /usr/share/xsessions /usr/local/bin "$DNWHOME")
for directory in /etc/lightdm/lightdm.conf.d /etc/X11/xorg.conf.d /usr/share/xsessions /usr/local/bin "$DNWHOME"; do
    directory_mode=$(stat -c '%a' "$directory")
    if [[ $(stat -c '%u' "$directory") != "$EUID" ]] ||
       (( (8#$directory_mode & 0022) != 0 || (8#$directory_mode & 0111) != 0111 )); then
        echo "Error: setup directory is not safely owned and accessible: $directory" >&2
        exit 1
    fi
done
if [[ "$IS_RPI" == true ]]; then
    cat > "$STATE_DIR/lightdm.candidate" <<EOF
[Seat:*]
autologin-user=$APP_USER
user-session=displaynetworks-kiosk
EOF
    cat > "$STATE_DIR/xorg-modesetting.candidate" <<'EOF'
Section "OutputClass"
    Identifier "vc4"
    MatchDriver "vc4"
    Driver "modesetting"
    Option "PrimaryGPU" "true"
EndSection
EOF
    install_managed xorg-modesetting /etc/X11/xorg.conf.d/99-modesetting.conf 644
else
    cat > "$STATE_DIR/lightdm.candidate" <<EOF
[Seat:*]
autologin-user=$APP_USER
xserver-command=X -s 0 -dpms -nocursor
user-session=displaynetworks-kiosk
EOF
fi
install_managed lightdm /etc/lightdm/lightdm.conf.d/90-displaynetworks-kiosk.conf 644
cat > "$STATE_DIR/session.candidate" <<'EOF'
[Desktop Entry]
Name=Display Networks Kiosk
Comment=Direct Chromium Kiosk without Window Manager
Exec=/usr/local/bin/displaynetworks-kiosk.sh
Type=Application
EOF
install_managed session /usr/share/xsessions/displaynetworks-kiosk.desktop 644
if [[ -L /etc/network/interfaces ]]; then
    echo "Error: refusing symlinked network interfaces file." >&2
    exit 1
fi
if [[ -f /etc/network/interfaces ]]; then
    TEMP_FILE=$(mktemp /etc/network/interfaces.setup.XXXXXXXX)
    sed 's/allow-hotplug/auto/g' /etc/network/interfaces > "$TEMP_FILE"
    mv -f -- "$TEMP_FILE" /etc/network/interfaces
    TEMP_FILE=""
fi
show_progress "Display session configured"

STAGE="kiosk configuration"
cat > "$STATE_DIR/kiosk.next" <<'EOF'
#!/bin/bash
set -euo pipefail

KIOSK_LOG="${XDG_STATE_HOME:-$HOME/.local/state}/displaynetworks-kiosk.log"
mkdir -p "$(dirname "$KIOSK_LOG")"
exec >>"$KIOSK_LOG" 2>&1

CONFIGFILE="/usr/share/displaynetworks/config.properties"
if [[ "$(id -u)" -eq 0 ]]; then
    echo "Error: This script cannot be run as root." >&2
    exit 1
fi
url=""
rotate=""
browser=""
while IFS='=' read -r key value; do
    case "$key" in
        url) url=$value ;;
        rotate) rotate=$value ;;
        browser) browser=$value ;;
    esac
done < "$CONFIGFILE"
if [[ -z "$url" || ! "$rotate" =~ ^(normal|left|right|inverted)$ ||
      ! "$browser" =~ ^/usr/bin/(chromium|chromium-browser)$ ]]; then
    echo "Error: invalid kiosk configuration." >&2
    exit 1
fi
until xset q &>/dev/null; do sleep 0.5; done
xset s off
xset s noblank
xset -dpms
if [[ "$rotate" != normal ]]; then xrandr -o "$rotate"; fi
unclutter -idle 0.1 -root &
rm -rf "$HOME/.config/chromium/Default/Cache"

configure_audio() {
    local attempt sink output last_error=""

    for ((attempt = 1; attempt <= 20; attempt++)); do
        if command -v pactl >/dev/null 2>&1 && sink=$(timeout 2s pactl get-default-sink 2>&1); then
            if [[ -n "$sink" && "$sink" != auto_null ]]; then
                if output=$(timeout 2s pactl set-sink-volume "$sink" 75% 2>&1) &&
                   output=$(timeout 2s pactl set-sink-mute "$sink" 0 2>&1); then
                    return 0
                fi
                last_error="pactl failed on $sink: ${output:-timed out}"
            fi
        fi
        sleep 1
    done

    if command -v amixer >/dev/null 2>&1; then
        local card control
        for card in 0 1; do
            for control in PCM Master HDMI; do
                if amixer -c "$card" sset "$control" 75% unmute >/dev/null 2>&1; then
                    return 0
                fi
            done
        done
    fi

    if [[ -n "$last_error" ]]; then
        echo "Warning: Could not configure audio output ($last_error); continuing." >&2
    else
        echo "No active audio sink found; continuing without audio." >&2
    fi
    return 0
}

configure_audio &
while true; do
    if ! (echo > /dev/tcp/1.1.1.1/53) &>/dev/null; then
        sleep 2
        continue
    fi
    CANVAS_RES=$(xrandr | grep -w connected | grep -oE '[0-9]+x[0-9]+' | head -n1 || echo "1920x1080")
    CANVAS_W=${CANVAS_RES%x*}
    CANVAS_H=${CANVAS_RES#*x}
    "$browser" \
        --kiosk \
        --disable-session-crashed-bubble \
        --overscroll-history-navigation=0 \
        --disable-pinch \
        --no-first-run \
        --disable-translate \
        --disable-infobars \
        --disable-suggestions-service \
        --disable-save-password-bubble \
        --autoplay-policy=no-user-gesture-required \
        --simulate-outdated-no-au='Tue, 31 Dec 2099 23:59:59 GMT' \
        --noerrdialogs \
        --window-position=0,0 \
        --window-size="${CANVAS_W},${CANVAS_H}" \
        --app="$url"
    sleep 1
done
EOF
kiosk_target=/usr/local/bin/displaynetworks-kiosk.sh
if [[ -f "$STATE_DIR/kiosk.intent" && ( -e "$kiosk_target" || -L "$kiosk_target" ) ]]; then
    if [[ -L "$kiosk_target" || ! -f "$kiosk_target" || $(stat -c '%u' "$kiosk_target") != "$EUID" ]]; then
        echo "Managed file differs from saved setup: $kiosk_target" >&2
        exit 1
    fi
    if ! cmp -s "$STATE_DIR/kiosk.next" "$kiosk_target"; then
        if [[ ! -f "$STATE_DIR/kiosk.candidate" ]] || ! cmp -s "$STATE_DIR/kiosk.candidate" "$kiosk_target"; then
            echo "Managed file differs from saved setup: $kiosk_target" >&2
            exit 1
        fi
        TEMP_FILE=$(mktemp "${kiosk_target}.setup.XXXXXXXX")
        install -m 755 -- "$STATE_DIR/kiosk.next" "$TEMP_FILE"
        mv -f -- "$TEMP_FILE" "$kiosk_target"
        TEMP_FILE=""
    fi
fi
mv -f -- "$STATE_DIR/kiosk.next" "$STATE_DIR/kiosk.candidate"
install_managed kiosk /usr/local/bin/displaynetworks-kiosk.sh 755

PROXY_BROWSER_URL=$(to_proxy_url "$BROWSER_URL")
printf 'url=%s\nrotate=%s\nbrowser=%s\n' "$PROXY_BROWSER_URL" "$ROTATION" "$BROWSER" > "$STATE_DIR/display-config.candidate"
install_managed display-config "$DNWHOME/config.properties" 644

STAGE="display recovery"
recovery_archive="$STATE_DIR/recovery.tar.gz"
recovery_download=$recovery_archive
if [[ ! -f "$recovery_archive" ]]; then
    recovery_download="$recovery_archive.tmp"
    curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --retry-connrefused \
        --connect-timeout 15 --max-time 300 -o "$recovery_download" "$RECOVERY_URL"
fi
gzip -t "$recovery_download"
rm -rf -- "$STATE_DIR/recovery"
python3 - "$recovery_download" "$STATE_DIR/recovery" <<'PY'
import sys
import tarfile
from pathlib import Path

expected = ['setup/display-reboot.sh', 'setup/install-display-recovery.py',
            'setup/kiosk-supervisor.py', 'setup/proxy.py']
target = Path(sys.argv[2])
with tarfile.open(sys.argv[1], 'r:gz') as archive:
    members = [item for item in archive.getmembers()
               if not (item.isdir() and item.name == 'setup')]
    if (sorted(item.name for item in members) != expected or
            not all(item.isfile() for item in members)):
        raise ValueError('Unexpected display release archive contents')
    (target / 'setup').mkdir(parents=True)
    for item in members:
        (target / item.name).write_bytes(archive.extractfile(item).read())
PY
# Cache only an archive that passed validation, so a bad download is fetched again.
if [[ "$recovery_download" != "$recovery_archive" ]]; then
    mv -f -- "$recovery_download" "$recovery_archive"
fi
recovery_hash=$(sha256sum "$recovery_archive")
recovery_hash=${recovery_hash%% *}
if [[ -f "$STATE_DIR/recovery.sha256" ]]; then
    [[ $(<"$STATE_DIR/recovery.sha256") == "$recovery_hash" ]] || {
        echo "Error: saved display release archive has changed." >&2
        exit 1
    }
else
    printf '%s\n' "$recovery_hash" > "$STATE_DIR/recovery.sha256.tmp"
    mv -f -- "$STATE_DIR/recovery.sha256.tmp" "$STATE_DIR/recovery.sha256"
fi
python3 "$STATE_DIR/recovery/setup/install-display-recovery.py"

STAGE="local caching proxy"
cp -f -- "$STATE_DIR/recovery/setup/proxy.py" "$STATE_DIR/proxy.candidate"
install_managed proxy "$DNWHOME/proxy.py" 644

if [[ -L "$PROXY_CACHE_DIR" ]]; then
    echo "Error: refusing symlinked proxy cache directory: $PROXY_CACHE_DIR" >&2
    exit 1
fi
mkdir -p "$PROXY_CACHE_DIR"
chown "$APP_USER:$APP_USER" "$PROXY_CACHE_DIR"
chmod 750 "$PROXY_CACHE_DIR"

cat > "$STATE_DIR/proxy-service.candidate" <<EOF
[Unit]
Description=Display Networks Local Caching Proxy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$APP_USER
Group=$APP_USER
Environment="KIOSK_CACHE_HOST=127.0.0.1"
Environment="KIOSK_CACHE_PORT=80"
Environment="KIOSK_CACHE_DIR=$PROXY_CACHE_DIR"
ExecStart=/usr/bin/python3 $DNWHOME/proxy.py
Restart=always
RestartSec=2
NoNewPrivileges=true
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=$PROXY_CACHE_DIR

[Install]
WantedBy=multi-user.target
EOF
install_managed proxy-service /etc/systemd/system/displaynetworks-proxy.service 644
systemctl daemon-reload
systemctl enable displaynetworks-proxy.service
show_progress "Kiosk configured"

STAGE="verification"
bash -n /usr/local/bin/displaynetworks-kiosk.sh
if [[ ! -x /usr/local/bin/displaynetworks-kiosk.sh || ! -x "$BROWSER" ]]; then
    echo "Error: kiosk or browser executable is missing." >&2
    exit 1
fi
if [[ $(systemctl get-default) != graphical.target ]] ||
   ! systemctl is-enabled --quiet lightdm ||
   ! systemctl is-enabled --quiet displaynetworks-proxy.service; then
    echo "Error: graphical target, LightDM, or proxy service is not enabled." >&2
    exit 1
fi
if [[ "$IS_RPI" == true ]]; then
    for forbidden in xserver-xorg-video-all xserver-xorg-video-fbdev xserver-xorg-video-amdgpu; do
        if dpkg-query -W -f='${db:Status-Status}' "$forbidden" 2>/dev/null | grep -qx installed; then
            echo "Error: forbidden Xorg driver installed on Raspberry Pi: $forbidden" >&2
            exit 1
        fi
    done
fi
for pkg in "${PKGS[@]}" unattended-upgrades apt-listchanges apt-config-auto-update; do
    [[ $(dpkg-query -W -f='${db:Status-Status}' "$pkg") == installed ]] || {
        echo "Error: package is not installed: $pkg" >&2
        exit 1
    }
done
for entry in lightdm:/etc/lightdm/lightdm.conf.d/90-displaynetworks-kiosk.conf \
    session:/usr/share/xsessions/displaynetworks-kiosk.desktop \
    kiosk:/usr/local/bin/displaynetworks-kiosk.sh \
    "display-config:$DNWHOME/config.properties" \
    "proxy:$DNWHOME/proxy.py" \
    proxy-service:/etc/systemd/system/displaynetworks-proxy.service; do
    name=${entry%%:*}
    target=${entry#*:}
    [[ ! -L "$target" ]] && cmp -s "$STATE_DIR/$name.candidate" "$target" || {
        echo "Error: verification failed for $target" >&2
        exit 1
    }
done
if [[ "$IS_RPI" == true ]]; then
    [[ ! -L /etc/X11/xorg.conf.d/99-modesetting.conf ]] &&
        cmp -s "$STATE_DIR/xorg-modesetting.candidate" /etc/X11/xorg.conf.d/99-modesetting.conf || {
        echo "Error: verification failed for /etc/X11/xorg.conf.d/99-modesetting.conf" >&2
        exit 1
    }
fi
current_boot_id=$(<"$BOOT_ID_FILE")
if [[ -z "$current_boot_id" ]]; then
    echo "Error: unable to determine the current boot ID." >&2
    exit 1
fi
printf '%s\n' "$current_boot_id" > "$STATE_DIR/complete.tmp"
mv -f -- "$STATE_DIR/complete.tmp" "$STATE_DIR/complete"
stop_progress
printf '\r\033[K\033[32m[========================================]\033[0m 100%%\n\n' >&3
echo "Configuration completed. Rebooting system..." >&3
STAGE="reboot"
reboot
