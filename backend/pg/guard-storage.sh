#!/bin/sh
set -eu
# Run before the official entrypoint (including the first initdb).
[ -d "$PGDATA" ] || { echo 'Missing PostgreSQL volume' >&2; exit 1; }
for path in "$PGDATA" "$PGDATA/pg_wal" "$PGDATA/base"; do
    [ -e "$path" ] || continue
    device=$(stat -Lc '%Hd:%Ld' "$path")
    grep -Eq '^CRYPT-LUKS[12]-' "/sys/dev/block/$device/dm/uuid" || {
        echo 'PostgreSQL requires a verified LUKS volume' >&2
        exit 1
    }
done
exec /usr/local/bin/docker-entrypoint.sh "$@"
