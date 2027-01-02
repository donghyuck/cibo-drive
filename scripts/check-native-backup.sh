#!/bin/bash
# Called only inside the isolated PostgreSQL rehearsal.
set -euo pipefail
cd "$(dirname "$0")/.."
container=$1
[[ $container =~ ^[0-9a-f]{64}$ ]]
[[ $(docker inspect -f '{{.HostConfig.NetworkMode}}' "$container") == none ]]
tmp=$(mktemp -d /tmp/cibo-native-backup.XXXXXXXX)
mock=
cleanup() {
  if [[ -n $mock ]]; then docker rm -fv "$mock" >/dev/null || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
db() { docker exec -i "$container" "$@"; }
sql() { db psql -X -q -v ON_ERROR_STOP=1 -U postgres -d "$@"; }
db createdb -U postgres -T legacy native_source
db createdb -U postgres native_restore
sql native_source <<'SQL'
INSERT INTO doc_artcl(artcl_idntfr, doc_space_idntfr, up_artcl_idntfr, artcl_nm, s3_objt_key, file_sz, file_sha256, cn_ver_no)
SELECT '11111111-1111-4111-8111-111111111111', 1, artcl_idntfr, 'restore.txt',
       '22222222-2222-4222-8222-222222222222', 7, encode(sha256('current'::bytea),'hex'), 1
FROM doc_artcl WHERE doc_space_idntfr=1 AND up_artcl_idntfr IS NULL AND storage_id=1;
INSERT INTO doc_artcl_ver(artcl_idntfr,cn_ver_no,s3_objt_key,file_sz,file_sha256)
VALUES ('11111111-1111-4111-8111-111111111111',0,'33333333-3333-4333-8333-333333333333',3,encode(sha256('old'::bytea),'hex'));
SQL
mkdir -p "$tmp/web/fixture" "$tmp/out"
printf current > "$tmp/web/fixture/22222222-2222-4222-8222-222222222222"
printf old > "$tmp/web/fixture/33333333-3333-4333-8333-333333333333"
mock=$(docker run -d --network "container:$container" --mount "type=bind,src=$tmp/web,dst=/web,readonly" \
  python:3-alpine@sha256:13776e2caf0d34b5e76aedb7cec8682d4912b694e2cfda15ec7391124c1d211b python -m http.server 8333 --bind 127.0.0.1 --directory /web)
native() {
  docker run --rm --network "container:$container" \
    --mount "type=bind,src=$tmp/out,dst=/out" \
    --mount type=volume,source=cibo-mac-debug-v1,target=/cache,readonly \
    -e CIBO_FIXTURE=isolated -e CIBO_BACKUP_DISK_CHECK=true \
    -e DATABASE_URL=postgresql://postgres@127.0.0.1:5432/native_source \
    -e S3_ENDPOINT=http://127.0.0.1:8333 -e S3_BUCKET=fixture \
    -e S3_ACCESS_KEY_ID=fixture -e S3_SECRET_ACCESS_KEY=fixture \
    --entrypoint /cache/debug/cibo-rust-api postgres:17-trixie@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57 "$@"
}
native --backup-snapshot /out/archive
native --backup-coverage /out/archive/manifest.json /out/coverage cibo-20270102T000000Z.tar.gz.age
age-keygen -o "$tmp/key" 2>"$tmp/keylog"
age-keygen -y "$tmp/key" > "$tmp/recipient"
tar -C "$tmp/out/archive" -czf - database.dump manifest.json objects | age -R "$tmp/recipient" -o "$tmp/archive.age"
mkdir "$tmp/restored"
age -d -i "$tmp/key" "$tmp/archive.age" | tar -xzf - -C "$tmp/restored"
node --input-type=module - "$tmp" <<'JS'
import {loadArchive} from './scripts/recovery/restore-snapshot.mjs';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const root = process.argv[2];
const manifest = await loadArchive(root+'/restored');
assert.equal(manifest.version,3);
assert.equal(manifest.files.length,1);
assert.equal(manifest.versions.length,1);
const keys = JSON.parse(readFileSync(root+'/out/coverage/cibo-20270102T000000Z.tar.gz.age.json'));
assert.deepEqual(keys,[...manifest.files,...manifest.versions].map(({storageId,key})=>({storageId,key})));
JS
db pg_restore -U postgres --single-transaction --clean --if-exists --no-owner --no-privileges -d native_restore < "$tmp/restored/database.dump"
for database in native_source native_restore; do
  sql "$database" -Atc "SELECT row_to_json(t) FROM doc_artcl t ORDER BY artcl_idntfr; SELECT row_to_json(t) FROM doc_artcl_ver t ORDER BY artcl_idntfr,cn_ver_no" > "$tmp/$database"
done
cmp "$tmp/native_source" "$tmp/native_restore"
printf corrupt > "$tmp/web/fixture/22222222-2222-4222-8222-222222222222"
if native --backup-snapshot /out/corrupt 2>"$tmp/error"; then exit 1; fi
grep -q 'object integrity mismatch' "$tmp/error"
test ! -e "$tmp/out/corrupt/manifest.json"
echo 'PASS: native snapshot, age round trip, reference reader, coverage, SQL restore, corrupt object rejection'
