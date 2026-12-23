#!/bin/sh
# Creates (or updates the password of) Keycloak's database and login in the bank's PostgreSQL.
# Runs on every start as the one-shot `identity-db` service, so it also works on databases
# created before Keycloak was added. It never drops anything.
set -eu

export PGPASSWORD="$POSTGRES_PASSWORD"
psql -v ON_ERROR_STOP=1 -q -h db -U "$POSTGRES_USER" -d postgres -v pw="$KEYCLOAK_DB_PASSWORD" <<'SQL'
SELECT 'CREATE ROLE keycloak LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'keycloak') \gexec
ALTER ROLE keycloak WITH LOGIN PASSWORD :'pw';
SELECT 'CREATE DATABASE keycloak OWNER keycloak' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'keycloak') \gexec
-- Each login reaches only its own databases.
SELECT format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', datname) FROM pg_database WHERE datname = 'keycloak' OR datname LIKE 'fineract%' \gexec
SQL
echo "Keycloak database ready"
