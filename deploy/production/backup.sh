#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
    printf 'Usage: %s [--local]\n' "$0" >&2
    exit 2
}

[[ $# -le 1 ]] || usage
mode=${1:-}
[[ -z $mode || $mode == --local ]] || usage
: "${AGE_RECIPIENT:?Set the age public recipient}"
if [[ $mode != --local ]]; then
    : "${OSS_BUCKET:?Set the private OSS bucket}"
    : "${OSS_ENDPOINT:?Set the OSS HTTPS endpoint}"
    [[ $OSS_ENDPOINT == https://* ]] || { printf 'OSS_ENDPOINT must use HTTPS.\n' >&2; exit 2; }
fi

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
compose=(docker compose --env-file "${DEPLOY_ENV_FILE:-/etc/whale/production.env}" -f "$script_dir/compose.yaml")
backup_dir=${BACKUP_DIR:-/var/lib/whale-backup}
retention_days=${LOCAL_RETENTION_DAYS:-3}
[[ $retention_days =~ ^[1-9][0-9]{0,2}$ ]] || { printf 'Invalid LOCAL_RETENTION_DAYS.\n' >&2; exit 2; }
install -d -m 0700 "$backup_dir"
exec 9>"$backup_dir/.lock"
flock -n 9 || { printf 'A backup is already running.\n' >&2; exit 1; }

find "$backup_dir" -maxdepth 1 -type f -name 'whale-*.tar.age' -mmin "+$((retention_days * 1440))" -delete
stage=$(mktemp -d "$backup_dir/.staging.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"${compose[@]}" exec -T --user postgres postgres pg_dump -U postgres -d whale \
    --format=custom --lock-wait-timeout=30s > "$stage/database.dump"
"${compose[@]}" exec -T new-api sh -ec '
    if [ -d /data/data/avatars ]; then
        exec tar -C /data -czf - data/avatars
    fi
    exec tar -czf - -T /dev/null
' > "$stage/avatars.tar.gz"

backup_name="whale-$(date -u +%Y%m%dT%H%M%S)-${stage##*.}.tar.age"
tar -C "$stage" -cf - database.dump avatars.tar.gz |
    age --encrypt --recipient "$AGE_RECIPIENT" --output "$stage/$backup_name"
archive="$backup_dir/$backup_name"
mv -- "$stage/$backup_name" "$archive"

if [[ $mode != --local ]]; then
    prefix=${OSS_PREFIX:-postgres-backups}
    destination="oss://$OSS_BUCKET/${prefix%/}/$backup_name"
    ossutil -c /etc/whale/ossutil.conf -e "$OSS_ENDPOINT" cp "$archive" "$destination"
    printf 'Uploaded %s\n' "$destination"
fi
printf 'Encrypted archive: %s\n' "$archive"
