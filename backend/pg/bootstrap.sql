-- Executed exactly once by the official image. The application never gets the bootstrap credential.
DO $init$
BEGIN
  -- Match the API's trimmed password even for files with a trailing LF or CRLF.
  EXECUTE format('CREATE ROLE sirius LOGIN PASSWORD %L',
    btrim(pg_read_file('/run/secrets/pg_password'), E' \t\r\n'));
END
$init$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO sirius;
