#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ -f main-images.tar ]; then
    docker image load -i main-images.tar
    set -- --no-build --pull never
else
    set -- --build
fi
docker compose -f compose.main.yaml up "$@" -d --wait --wait-timeout 320
port=${SIRIUS_MAIN_PORT:-8080}
echo "API       http://localhost:$port/health"
echo "Emulator  10.0.2.2:$port"
echo "Phone     Wi-Fi IPv4:$port"
if command -v ip >/dev/null 2>&1; then
    ip -4 -br addr show scope global || true
elif command -v ipconfig >/dev/null 2>&1; then
    ipconfig getifaddr en0 || true
fi
if [ ! -f server-config/server.env ]; then
    echo "Admin     http://localhost:${SIRIUS_MAIN_ADMIN_PORT:-8082}"
    echo "Local admin key: docker compose -f compose.main.yaml exec api cat /app/data/admin-key"
    echo "Mailpit   http://localhost:${SIRIUS_MAIN_MAIL_PORT:-8026}"
fi
