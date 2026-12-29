#!/bin/bash
set -euo pipefail

[[ -f /var/run/reboot-required ]] || exit 0

url=""
while IFS='=' read -r key value; do
    [[ "$key" != url ]] || url=$value
done < /usr/share/displaynetworks/config.properties

if [[ ! "$url" =~ ^https?://[^/?#[:space:][:cntrl:]]+[^[:space:][:cntrl:]]*$ ]]; then
    echo "Cannot check reboot readiness: invalid kiosk URL." >&2
    exit 1
fi

if curl -q --silent --show-error --fail --location --max-time 15 \
    --proto '=http,https' --proto-redir '=http,https' --output /dev/null -- "$url"; then
    echo "Update reboot required and kiosk URL is reachable; rebooting."
    systemctl reboot
else
    echo "Update reboot deferred: kiosk URL is unreachable." >&2
fi
