#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
dir=server-config
case "${1:-}" in
    --synthetic)
        dir=server-config/synthetic
        set -- -f compose.main.yaml -f compose.synthetic.yaml --profile synthetic -p sirius-review-ai
        ;;
    --secure)
        dir=server-config/secure
        : "${SIRIUS_STATE_DIR:?set SIRIUS_STATE_DIR}" "${SIRIUS_DB_DIR:?set SIRIUS_DB_DIR}"
        if [ -f main-images.tar ]; then
            echo 'The secure profile requires the source distribution.' >&2
            exit 1
        fi
        if [ ! -s "$dir/postgres-runtime" ] || [ ! -s "$dir/postgres-owner" ] || [ ! -s "$dir/postgres-password" ]; then
            if [ -f "$SIRIUS_STATE_DIR/postgres-initialized" ] || [ -f "$SIRIUS_DB_DIR/PG_VERSION" ] ||
                [ -e "$dir/postgres-owner" ] || [ -e "$dir/postgres-password" ] || [ -e "$dir/postgres-runtime" ]; then
                echo 'Restore all three original secure credentials.' >&2
                exit 1
            fi
        fi
        set -- -f compose.main.yaml -f compose.secure.yaml -p sirius-review-secure
        ;;
    '')
        if [ ! -f server-config/public/server.env ] && [ ! -f server-config/server.env ]; then
            echo 'Configure SMTP, or run sh start-server.sh --synthetic for @example.test.' >&2
            exit 1
        fi
        set -- -f compose.main.yaml
        ;;
    *) echo 'Usage: sh start-server.sh [--synthetic|--secure]' >&2; exit 1 ;;
esac
mkdir -p "$dir/public"
if [ ! -f "$dir/postgres-owner" ] || [ ! -f "$dir/postgres-password" ]; then
    # Use the resolved Compose project, including overrides in .env.
    config=$(docker compose "$@" config)
    project=$(printf '%s\n' "$config" | sed -n 's/^name: //p')
    if [ -z "$project" ]; then
        echo 'Cannot determine the Compose project' >&2
        exit 1
    fi
    volumes=$(docker volume ls --format '{{.Name}}')
    if printf '%s\n' "$volumes" | grep -Fqx -- "${project}_postgres-data" || [ -f "$dir/postgres-owner" ] || [ -f "$dir/postgres-password" ]; then
        echo 'Restore both PostgreSQL credentials in server-config' >&2
        exit 1
    fi
    for file in postgres-owner postgres-password; do
        password=$(openssl rand -hex 32)
        (set -C; printf '%s' "$password" > "$dir/$file")
    done
    unset password
fi
if [ "$dir" = server-config/secure ]; then
    if [ ! -f "$dir/postgres-runtime" ]; then
        password=$(openssl rand -hex 32)
        (set -C; printf '%s' "$password" > "$dir/postgres-runtime")
        unset password
    fi
    SIRIUS_PG_RUNTIME_SECRET=$(cat "$dir/postgres-runtime")
    export SIRIUS_PG_RUNTIME_SECRET
fi
if [ "$dir" = server-config ] && [ -f server-config/server.env ] && [ ! -f server-config/public/server.env ]; then
    cp server-config/server.env server-config/public/server.env
fi
set -- "$@" -f compose.posix.yaml up
if [ -f main-images.tar ]; then
    docker image load -i main-images.tar
    set -- "$@" --no-build --pull never
else
    set -- "$@" --build
fi
SIRIUS_PG_OWNER_SECRET=$(cat "$dir/postgres-owner")
SIRIUS_PG_APP_SECRET=$(cat "$dir/postgres-password")
if [ -z "$SIRIUS_PG_OWNER_SECRET" ] || [ -z "$SIRIUS_PG_APP_SECRET" ]; then
    echo 'Empty PostgreSQL credentials. Restore both original files in server-config.' >&2
    exit 1
fi
SIRIUS_PG_OWNER_SECRET="$SIRIUS_PG_OWNER_SECRET" SIRIUS_PG_APP_SECRET="$SIRIUS_PG_APP_SECRET" \
    docker compose "$@" -d --wait --wait-timeout 320
unset SIRIUS_PG_OWNER_SECRET SIRIUS_PG_APP_SECRET SIRIUS_PG_RUNTIME_SECRET
port=${SIRIUS_MAIN_PORT:-8080}
echo "API       http://localhost:$port/health"
echo "Emulator  10.0.2.2:$port"
echo "USB       adb reverse tcp:$port tcp:$port"
if [ "$dir" = server-config/synthetic ]; then
    echo "Mailpit   http://localhost:${SIRIUS_MAIN_MAIL_PORT:-8026}"
fi
