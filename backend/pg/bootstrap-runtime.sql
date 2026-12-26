-- Applied only to fresh databases in the protected profile.
DO $init$
BEGIN
  EXECUTE format('CREATE ROLE sirius_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L',
    btrim(pg_read_file('/run/secrets/pg_runtime'), E' \t\r\n'));
END
$init$;
GRANT USAGE ON SCHEMA public TO sirius_runtime;
