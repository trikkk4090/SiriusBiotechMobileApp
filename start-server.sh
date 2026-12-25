#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
mkdir -p server-config/public
if [ ! -f server-config/postgres-owner ] || [ ! -f server-config/postgres-password ]; then
    volumes=$(docker volume ls --format '{{.Name}}')
    if printf '%s\n' "$volumes" | grep -qx sirius-main_postgres-data || [ -f server-config/postgres-owner ] || [ -f server-config/postgres-password ]; then
        echo 'Restore both PostgreSQL credentials in server-config' >&2
        exit 1
    fi
    for file in postgres-owner postgres-password; do
        openssl rand -hex 32 > "server-config/$file"
    done
fi
if [ -f server-config/server.env ] && [ ! -f server-config/public/server.env ]; then
    cp server-config/server.env server-config/public/server.env
fi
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
echo "USB       adb reverse tcp:$port tcp:$port"
echo "Admin     http://localhost:${SIRIUS_MAIN_ADMIN_PORT:-8082}"
echo "Local admin key: docker compose -f compose.main.yaml exec api cat /app/data/admin-key"
if [ ! -f server-config/public/server.env ]; then
    echo "Mailpit   http://localhost:${SIRIUS_MAIN_MAIL_PORT:-8026}"
fi
