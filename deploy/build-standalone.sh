#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
image=${1:?Supply an explicit non-production image tag}
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cp apps/rust-api/target/release/cibo-rust-api "$dir/"
for codec in requirements.txt extract.py ebook.py thumbnail.py; do
    cp "apps/api/extraction/$codec" "$dir/"
done
docker build --provenance=false --label "org.opencontainers.image.revision=${GITHUB_SHA:-local}" -f deploy/standalone.Dockerfile -t "$image" "$dir"
