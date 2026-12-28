#!/bin/sh
# Developer workstation / CI only. No access to production or its credentials.
set -eu
if [ -r /proc/meminfo ] && ! awk '/^MemTotal:/ {ok=$2>=2097152} END {exit !ok}' /proc/meminfo; then
  echo 'Use a separate build host with at least 2 GiB RAM' >&2
  exit 1
fi
if [ -r /sys/fs/cgroup/memory.max ]; then
  limit=$(cat /sys/fs/cgroup/memory.max)
  if [ "$limit" != max ] && [ "$limit" -lt 2147483648 ]; then
    echo 'Build refused in a memory-limited environment' >&2
    exit 1
  fi
fi
cd "$(dirname "$0")/.."
platform=${1:-linux/amd64}
case "$platform" in linux/amd64|linux/arm64) ;; *) exit 2;; esac
revision=$(git rev-parse --verify HEAD)
dest=${2:-"cibo-api-$revision.tar"}
test ! -e "$dest"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
git archive --format=tar -o "$stage/src.tar" "$revision"
docker buildx build --platform "$platform" --provenance=false --target api -f deploy/Dockerfile \
  --label "org.opencontainers.image.revision=$revision" \
  --tag "cibo-api:$revision" --load - < "$stage/src.tar"
image=$(docker image inspect --format '{{.Id}}' "cibo-api:$revision")
docker image save -o "$stage/api.tar" "$image"
echo "Image: $image"
mv "$stage/api.tar" "$dest"
python3 - "$dest" <<'PY'
import hashlib, sys
with open(sys.argv[1], 'rb') as f:
    digest = hashlib.sha256()
    for chunk in iter(lambda: f.read(1024*1024), b''):
        digest.update(chunk)
print('Archive:', sys.argv[1], 'SHA-256:', digest.hexdigest())
PY
