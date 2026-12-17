#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# != 2 || ! -f $1 || ! -f $2 ]]; then
    printf 'Usage: %s archive.tar.age age-identity-file\n' "$0" >&2
    exit 2
fi

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
compose=(docker compose --env-file "${DEPLOY_ENV_FILE:-/etc/whale/production.env}" -f "$script_dir/compose.yaml")
stage=$(mktemp -d)
scratch_db="whale_restore_$(openssl rand -hex 8)"
created=false
cleanup() {
    local result=$?
    if [[ $created == true ]]; then
        "${compose[@]}" exec -T --user postgres postgres dropdb -U postgres "$scratch_db" || result=1
    fi
    rm -rf -- "$stage" || result=1
    exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

age --decrypt --identity "$2" --output "$stage/bundle.tar" "$1"
tar -xOf "$stage/bundle.tar" database.dump > "$stage/database.dump"
tar -xOf "$stage/bundle.tar" avatars.tar.gz > "$stage/avatars.tar.gz"
tar -tzf "$stage/avatars.tar.gz" > /dev/null

"${compose[@]}" exec -T --user postgres postgres createdb -U postgres --template=template0 --owner=whale "$scratch_db"
created=true
"${compose[@]}" exec -T --user postgres postgres pg_restore -U postgres --dbname="$scratch_db" \
    --role=whale --no-owner --no-acl --single-transaction --exit-on-error < "$stage/database.dump"
"${compose[@]}" exec -T --user postgres postgres psql -X -U postgres -d "$scratch_db" --set ON_ERROR_STOP=1 <<'SQL'
SELECT 'users' AS relation, count(*) FROM users
UNION ALL SELECT 'conversations', count(*) FROM conversations
UNION ALL SELECT 'messages', count(*) FROM messages
UNION ALL SELECT 'logs', count(*) FROM logs;
SELECT schemaname, tablename, indexname FROM pg_indexes
WHERE schemaname = 'public' AND tablename IN ('users', 'conversations', 'messages', 'logs')
ORDER BY tablename, indexname;
SQL
printf 'Restore verification passed on %s.\n' "$scratch_db"
