#!/bin/bash
set -e

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
CREATE USER xmylo_app WITH PASSWORD '${XMYLO_APP_DB_PASSWORD}';
CREATE USER keycloak WITH PASSWORD '${KEYCLOAK_DB_PASSWORD}';

CREATE DATABASE xmylo_platform OWNER xmylo_app;
CREATE DATABASE xmylo_customer OWNER xmylo_app;
CREATE DATABASE xmylo_account OWNER xmylo_app;
CREATE DATABASE xmylo_ledger OWNER xmylo_app;
CREATE DATABASE xmylo_transaction OWNER xmylo_app;
CREATE DATABASE xmylo_approval OWNER xmylo_app;
CREATE DATABASE xmylo_reporting OWNER xmylo_app;

CREATE DATABASE keycloak OWNER keycloak;
EOSQL
