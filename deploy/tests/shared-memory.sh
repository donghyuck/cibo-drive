#!/bin/sh
# Local-only, no host sockets or real data. The DB is external to the app VM.
set -eu
cd "$(dirname "$0")/../.."
: "${CIBO_TEST_NODE:?previous API image}" "${CIBO_TEST_WEB:?matching Caddy image}"
base="cibo-ram-$$"
dir=$(mktemp -d)
cleanup() {
  docker rm -fv "$base-db" "$base-web" "$base-app" >/dev/null 2>&1 || true
  docker network rm "$base" >/dev/null 2>&1 || true
  rm -rf "$dir"
}
trap cleanup EXIT
docker network create --internal "$base" >/dev/null
docker run -d --name "$base-db" --network "$base" --network-alias db \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine \
  -c log_statement=all -c 'log_line_prefix=%n %a ' >/dev/null
# The initialization server accepts Unix sockets before PostgreSQL listens on TCP.
attempt=0
until docker exec "$base-db" pg_isready -q -h 127.0.0.1 -U postgres -d postgres; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 45 ]; then
    echo "Test PostgreSQL did not become ready on TCP" >&2
    exit 1
  fi
  sleep 1
done
docker create --name "$base-web" "$CIBO_TEST_WEB" >/dev/null
docker cp "$base-web:/usr/bin/caddy" "$dir/caddy"
docker run --name "$base-app" --user 0 --network "$base" --memory 1g --memory-swap 1g \
  -v "$dir/caddy:/usr/local/bin/caddy:ro" \
  -v "$PWD/apps/api/package.json:/app/apps/candidate/package.json:ro" \
  -v "$PWD/apps/api/dist:/app/apps/candidate/dist:ro" \
  -v "$PWD/apps/api/migrations:/app/apps/candidate/migrations:ro" \
  -v "$PWD/deploy/api-release.py:/release.py:ro" -v "$PWD/deploy/tests:/tests:ro" --entrypoint python3 "$CIBO_TEST_NODE" \
  -u /tests/shared-memory.py >"$dir/result" || { cat "$dir/result"; exit 1; }
cat "$dir/result"
docker logs "$base-db" >"$dir/pg" 2>&1
python3 - "$dir" <<'PY'
import sys
from pathlib import Path
d = Path(sys.argv[1])
release = float(next(x.split()[1] for x in (d/'result').read_text().splitlines() if x.startswith('ACTIVATE ')))
for name in ['old','rejected','new','restored']:
    calls = [float(line.split()[0]) for line in (d/'pg').read_text().splitlines()
             if ' '+name+' ' in line and 'SELECT t.artcl_idntfr id,a.doc_space_idntfr space,t.idx_mdl_nm' in line]
    print(name, 'index polls', len(calls))
    if name == 'rejected':
        assert not calls
    else:
        assert calls
    if name == 'new':
        assert min(calls) >= release
PY
