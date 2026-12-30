#!/usr/bin/env bash
# Replace the database password of a Docker Compose installation.
#
#   bash scripts/rotate-db-password.sh
#
# Changes it inside Postgres, writes it to .env and recreates the containers
# (about a minute of downtime). Data volumes are not touched. If the app does
# not come back healthy, the previous password is restored.
set -Eeuo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
[ -f docker-compose.yml ] && [ -f .env ] || { echo "Run this from an EmperorClaw Docker installation (docker-compose.yml and .env)." >&2; exit 1; }
COMPOSE=(docker compose)
docker info >/dev/null 2>&1 || COMPOSE=(sudo docker compose)
"${COMPOSE[@]}" exec -T postgres pg_isready -U emperor -d emperor >/dev/null || { echo "The postgres service is not running. Start it with: docker compose up -d" >&2; exit 1; }

OLD_PASSWORD=$(awk 'index($0, "POSTGRES_PASSWORD=") == 1 { sub(/^[^=]*=/, ""); sub(/\r$/, ""); value=$0 } END { print value }' .env)
case "$OLD_PASSWORD" in \"*\"|\'*\') OLD_PASSWORD="${OLD_PASSWORD:1:${#OLD_PASSWORD}-2}";; esac
OLD_PASSWORD="${OLD_PASSWORD:-emperor}"
NEW_PASSWORD=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
[ "${#NEW_PASSWORD}" = 64 ] || { echo "Could not generate a password." >&2; exit 1; }

# Sent over stdin and the container's local socket: never in a process list.
set_db_password() {
    local escaped
    escaped=$(printf '%s' "$1" | sed "s/'/''/g")
    printf "ALTER USER emperor PASSWORD '%s';\n" "$escaped" | "${COMPOSE[@]}" exec -T postgres psql -q -v ON_ERROR_STOP=1 -U emperor -d emperor >/dev/null
}
app_healthy() {
    local attempt
    for ((attempt=1; attempt<=${EMPEROR_READY_ATTEMPTS:-90}; attempt++)); do
        if "${COMPOSE[@]}" exec -T app wget -qO- http://127.0.0.1:3000/api/health >/dev/null 2>&1; then return 0; fi
        sleep 2
    done
    return 1
}

umask 077
BACKUP=$(mktemp .env.before-rotate.XXXXXX)
cp .env "$BACKUP"
restore() {
    trap - ERR INT TERM HUP
    echo "The change did not complete. Restoring the previous password..." >&2
    cat "$BACKUP" > .env
    "${COMPOSE[@]}" up -d postgres >/dev/null 2>&1 || true
    local attempt
    for ((attempt=1; attempt<=30; attempt++)); do
        if set_db_password "$OLD_PASSWORD" 2>/dev/null; then break; fi
        sleep 2
    done
    "${COMPOSE[@]}" up -d
    if app_healthy; then rm -f "$BACKUP"; echo "Restored. Nothing changed." >&2
    else echo "The app is not healthy. The previous settings are in $BACKUP. Check: docker compose logs app postgres" >&2; fi
    exit 1
}
trap restore ERR INT TERM HUP

echo "Changing the database password..."
set_db_password "$NEW_PASSWORD"
{ awk 'index($0, "POSTGRES_PASSWORD=") != 1' "$BACKUP"; printf 'POSTGRES_PASSWORD=%s\n' "$NEW_PASSWORD"; } > .env
"${COMPOSE[@]}" up -d
echo "Waiting for the app..."
app_healthy || restore
trap - ERR INT TERM HUP
rm -f "$BACKUP"
echo "Done. The new password is in .env."
