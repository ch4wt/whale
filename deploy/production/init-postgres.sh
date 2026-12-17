#!/usr/bin/env bash
set -euo pipefail

if [[ ${POSTGRES_DB:-} != whale || ! ${APP_DB_PASSWORD:-} =~ ^[a-f0-9]{64}$ ]]; then
    printf 'Set POSTGRES_DB=whale and generate APP_DB_PASSWORD with openssl rand -hex 32.\n' >&2
    exit 1
fi

psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set ON_ERROR_STOP=1 <<'SQL'
\getenv app_password APP_DB_PASSWORD
CREATE ROLE whale LOGIN PASSWORD :'app_password';
ALTER DATABASE whale OWNER TO whale;
REVOKE CONNECT ON DATABASE whale FROM PUBLIC;
SQL
