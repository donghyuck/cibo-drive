#!/bin/bash
# No published ports, host database, credentials or persistent volumes.
set -euo pipefail
cd "$(dirname "$0")/.."
image=$(awk '/^  db:/{db=1;next} db && /image:/{print $2;exit}' compose.yml)
[[ $image == postgres:*@sha256:* ]]
tmp=$(mktemp -d /tmp/cibo-db-check.XXXXXXXX)
container=
server=
cleanup() {
  if [[ -n $server ]]; then docker rm -fv "$server" >/dev/null || true; fi
  if [[ -n $container ]]; then docker rm -fv "$container" >/dev/null; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
container=$(docker run -d --network none -e POSTGRES_HOST_AUTH_METHOD=trust \
  --mount "type=bind,src=$PWD/apps/api/migrations,dst=/check/apps/api/migrations,readonly" \
  --mount "type=bind,src=$PWD/scripts/migrate.psql,dst=/check/scripts/migrate.psql,readonly" "$image")
db() { docker exec -i "$container" "$@"; }
for _ in {1..60}; do
  if db pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
sql() { db psql -X -q -v ON_ERROR_STOP=1 -U postgres -d "$@"; }
migrate() { sql "$1" -f /check/scripts/migrate.psql >/dev/null; }
schema() {
  db pg_dump -U postgres -s "$1" | sed '/^\\restrict /d; /^\\unrestrict /d'
}
for name in fresh legacy restored conflict; do db createdb -U postgres "$name"; done
migrate fresh
schema fresh > "$tmp/expected"
migrate fresh
schema fresh > "$tmp/repeated"
diff -u "$tmp/expected" "$tmp/repeated"
sql legacy -f /check/apps/api/migrations/001-initial.sql
migrate legacy
schema legacy > "$tmp/upgraded"
diff -u "$tmp/expected" "$tmp/upgraded"
if [[ ${1:-} == --rust ]]; then
  schema_name=bench_00000000000000000000000000000001
  sql fresh -c "CREATE SCHEMA $schema_name" -c "SET search_path TO $schema_name" \
    -f /check/scripts/migrate.psql >/dev/null
fi
sql fresh -c "CREATE TABLE recovery_probe(id integer primary key, body text); INSERT INTO recovery_probe VALUES (1,'복구 확인');"
db pg_dump -U postgres -Fc fresh | db pg_restore -U postgres --exit-on-error -d restored
migrate restored
[[ $(sql restored -Atc 'SELECT body FROM recovery_probe WHERE id=1') == '복구 확인' ]]
schema fresh > "$tmp/before"
schema restored > "$tmp/after"
diff -u "$tmp/before" "$tmp/after"
sql conflict -c 'CREATE TABLE accounts(id int); CREATE TABLE user_acnt(id int);'
if migrate conflict 2>"$tmp/error"; then exit 1; fi
grep -q 'Conflicting Cibo Drive schemas' "$tmp/error"
[[ $(sql conflict -Atc "SELECT count(*) FROM pg_tables WHERE schemaname='public'") == 2 ]]
echo 'PASS: fresh, repeat, legacy, SQL restore, conflicting schemas'


if [[ ${1:-} == --rust ]]; then
  # The server shares only the DB container's isolated loopback interface.
  for database in fresh restored; do
    server=$(docker run -d --network "container:$container" --read-only \
      --mount type=volume,source=cibo-mac-debug-v1,target=/cache,readonly \
      -e CIBO_FIXTURE=isolated -e CIBO_SCHEMA="$schema_name" \
      -e DATABASE_URL="postgresql://postgres@127.0.0.1:5432/$database" \
      -e S3_ENDPOINT=http://127.0.0.1:8333 -e S3_BUCKET=fixture \
      -e S3_ACCESS_KEY_ID=fixture -e S3_SECRET_ACCESS_KEY=fixture \
      cibo-rust-mac:local /cache/debug/cibo-rust-api --rehearse)
    port=
    for _ in {1..30}; do
      port=$(docker logs "$server" 2>&1 | sed -nE 's@^READY http://127\.0\.0\.1:([0-9]+)/api/$@\1@p')
      [[ -z $port ]] || break
      sleep 1
    done
    if [[ -z $port ]]; then docker logs "$server"; exit 1; fi
    docker exec -i "$server" timeout 15 bash -es -- "$port" <<'PROBE'
check() {
  exec 3<>"/dev/tcp/127.0.0.1/$port"
  printf 'GET %s HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n' "$1" >&3
  read -r protocol status reason <&3
  echo "$1 $status"
  [[ $status == "$2" ]]
  exec 3>&-
}
port=$1
check /healthz 200
check /api/config 200
check /api/me 401
check /api/search 401
PROBE
    docker stop -t 10 "$server" >/dev/null
    [[ $(docker inspect -f '{{.State.ExitCode}}' "$server") == 0 ]]
    docker rm -v "$server" >/dev/null
    server=
    echo "PASS: native API on $database database and graceful shutdown"
  done
  bash scripts/check-native-backup.sh "$container"
fi
