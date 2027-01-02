#!/bin/sh
set -eu
for attempt in $(seq 1 8); do
  if curl -fsS --max-time 2 -D - -o /dev/null "$1/api/config" | grep -iq '^x-cibo-runtime: rust'; then
    test "$(curl -sS -o /dev/null -w "%{http_code}" --max-time 3 "$1/api/admin/storage")" = 401
    exit 0
  fi
  sleep 1
done
exit 1
