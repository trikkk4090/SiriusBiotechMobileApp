#!/bin/bash
# Sourced by run.sh. Only the first installation accepts a local pg_dump.
sql() {
    compose exec -T db psql -X -qAt -v ON_ERROR_STOP=1 -U sirius -d sirius "$@"
}

import_local() {
    local incoming=/run/sirius-vps marker="$disk/private/initial.sha256" digest stored tables
    if [[ -s $marker ]]; then
        stored=$(sql -c "SELECT details->>'sha256' FROM migrations WHERE name='vps-import'")
        [[ $stored == "$(cat "$marker")" && $stored =~ ^[0-9a-f]{64}$ ]] || fail "Unexpected production database"
        return
    fi
    [[ -s $incoming/initial.dump && -s $incoming/initial.sha256 ]] || fail "Missing first PostgreSQL transfer"
    digest=$(cat "$incoming/initial.sha256")
    [[ $digest =~ ^[0-9a-f]{64}$ && $digest == "$(sha256sum "$incoming/initial.dump" | cut -d ' ' -f1)" ]] ||
        fail "Transfer checksum mismatch"
    tables=$(sql -c "SELECT count(*) FROM pg_tables WHERE schemaname='public'")
    if [[ ! -e $marker.pending && $tables == 0 ]]; then
        printf '%s\n' "$digest" > "$marker.pending"
    fi
    [[ -s $marker.pending && $(cat "$marker.pending") == "$digest" ]] || fail "Refusing to overwrite an existing database"
    if [[ $tables == 0 ]]; then
        compose exec -T db pg_restore --no-password --single-transaction --exit-on-error \
            --no-owner --no-privileges -U sirius -d sirius < "$incoming/initial.dump"
    fi
    stored=$(sql -c "SELECT details->>'sha256' FROM migrations WHERE name='vps-import'")
    [[ -z $stored || $stored == "$digest" ]] || fail "Previously imported another database"
    sql -v sha="$digest" <<'SQL'
BEGIN;
DO $check$
BEGIN
  IF NOT EXISTS (SELECT FROM migrations WHERE name='initial' AND NOT coalesce((details->>'synthetic')::boolean,false))
     OR EXISTS (SELECT FROM migrations WHERE name='ledger')
     OR to_regclass('sirius_restore_pending') IS NOT NULL
     OR NOT EXISTS (SELECT FROM forum WHERE id=1 AND NOT (settings ? 'purgedAt')) THEN
    RAISE EXCEPTION 'Expected an active, non-synthetic local installation without an existing deletion ledger';
  END IF;
END
$check$;
INSERT INTO migrations(name,details) VALUES ('vps-import',jsonb_build_object('sha256', :'sha'::text))
ON CONFLICT DO NOTHING;
DELETE FROM sessions;
DELETE FROM email_challenges;
DELETE FROM pending_registrations;
-- Earlier local releases predate the mail reservation table. prepare.mjs creates it.
DO $mail$
BEGIN
  IF to_regclass('public.mail_pending') IS NOT NULL THEN
    DELETE FROM public.mail_pending;
  END IF;
END
$mail$;
UPDATE forum SET settings = settings || '{"draft":true}'::jsonb WHERE id=1;
COMMIT;
SQL
    stored=$(sql -c "SELECT details->>'sha256' FROM migrations WHERE name='vps-import'")
    [[ $stored == "$digest" ]] || fail "Previously imported another database"
    mv "$marker.pending" "$marker"
}
