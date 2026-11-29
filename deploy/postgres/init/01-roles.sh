#!/bin/sh
# Creates what the services connect as, the first time the Postgres volume is empty: app_user,
# the role RLS constrains, with the password from env/postgres.env, and the clavis database,
# owned by postgres, which the migrations run as. The grants are the development database's.
# psql quotes the password itself (:'app_password'), so no character in it can end the statement.
set -eu

: "${APP_USER_PASSWORD:?APP_USER_PASSWORD must be set in env/postgres.env}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_password="$APP_USER_PASSWORD" <<'SQL'
CREATE ROLE app_user LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE DATABASE clavis OWNER postgres;
\connect clavis
GRANT USAGE ON SCHEMA public TO app_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;
SQL
