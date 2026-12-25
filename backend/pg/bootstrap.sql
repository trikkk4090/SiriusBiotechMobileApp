-- Executed exactly once by the official image. The application never gets the bootstrap credential.
DO $init$
BEGIN
  EXECUTE format('CREATE ROLE sirius LOGIN PASSWORD %L',trim(pg_read_file('/run/secrets/pg_password')));
END
$init$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO sirius;
