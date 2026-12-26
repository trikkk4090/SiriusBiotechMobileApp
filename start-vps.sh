#!/bin/bash
set -Eeuo pipefail
umask 022
cd "$(dirname "$0")"
fail() { echo "$*" >&2; exit 1; }
[[ $EUID == 0 && $(uname -m) == x86_64 && -d /run/systemd/system ]] ||
    fail "Run as root on Debian/Ubuntu x86-64 with systemd"
[[ $(pwd -P) == /opt/sirius-vps ]] || fail "Extract the VPS bundle in /opt/sirius-vps"
[[ -s /etc/default/sirius-vps ]] || fail "Configure SIRIUS_HOST in /etc/default/sirius-vps"
[[ -s SHA256SUMS ]] || fail "Missing package manifest"
sha256sum --check --strict --quiet SHA256SUMS
if [[ ! -e /var/lib/sirius-vps/installed ]]; then
    for file in initial.dump initial.sha256; do
        [[ -s /run/sirius-vps/$file ]] || fail "Missing private transfer /run/sirius-vps/$file"
    done
fi

source /etc/os-release
[[ $ID == debian || $ID == ubuntu ]] || fail "Expected Debian or Ubuntu"
export DEBIAN_FRONTEND=noninteractive
if ! command -v cryptsetup >/dev/null || ! command -v curl >/dev/null || ! command -v openssl >/dev/null ||
   ! command -v mkfs.ext4 >/dev/null || ! command -v dmsetup >/dev/null; then
    apt-get update
    apt-get install -y ca-certificates curl openssl cryptsetup-bin dmsetup e2fsprogs util-linux
fi
if ! command -v docker >/dev/null; then
    install -d -m 0755 /etc/apt/keyrings
    curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/sirius-docker.asc
    chmod 0644 /etc/apt/keyrings/sirius-docker.asc
    printf 'deb [arch=amd64 signed-by=/etc/apt/keyrings/sirius-docker.asc] https://download.docker.com/linux/%s %s stable\n' \
        "$ID" "$VERSION_CODENAME" > /etc/apt/sources.list.d/sirius-docker.list
    chmod 0644 /etc/apt/sources.list.d/sirius-docker.list
    apt-get update
    apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
fi
systemctl enable --now docker
docker compose up --help | grep -q -- '--wait-timeout' || fail "Docker Compose with --wait-timeout required"
COMPOSE_DISABLE_ENV_FILE=1 docker compose -f compose.vps.yaml config -q
docker image load -i images.tar
chmod 0644 backend/pg/bootstrap*.sql backend/pg/guard-storage.sh deploy/Caddyfile
install -m 0644 deploy/sirius-vps.service /etc/systemd/system/sirius-vps.service
systemctl daemon-reload
systemctl enable sirius-vps.service
if ! systemctl reload-or-restart sirius-vps.service; then
    journalctl -u sirius-vps.service -n 25 --no-pager
    fail "Startup incomplete. Check the service log."
fi
echo "Ready. Check HTTPS /health on the configured host."
