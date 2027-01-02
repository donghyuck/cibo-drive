#!/bin/bash
set -eu -o pipefail
test "$GITHUB_ACTIONS" = true
test "$RUNNER_ARCH" = X64
cargo build --manifest-path apps/rust-api/Cargo.toml --release --locked
docker build --target api -f deploy/Dockerfile -t cibo-base:"$GITHUB_SHA" .
docker build --network=none -f deploy/rust.Dockerfile --build-arg BASE=cibo-base:"$GITHUB_SHA" \
  --label "org.opencontainers.image.revision=$GITHUB_SHA" -t cibo-native:"$GITHUB_SHA" apps/rust-api/target/release/
image=$(docker image inspect --format '{{.Id}}' cibo-native:"$GITHUB_SHA")
docker run --rm --network=none --entrypoint sh "$image" -ec 'ldd /app/cibo-rust-api && node --check apps/api/dist/rust-reads.js'
docker image save -o candidate.tar "$image"
echo "Candidate image $image"
sha256sum candidate.tar
