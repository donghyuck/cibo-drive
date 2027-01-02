#!/bin/bash
# Run from Finder or the shell. Use only local test code and temporary data.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
if [[ ${1:-} == --native ]]; then
  cd apps/rust-api
  cargo fmt --check
  exec cargo test --locked --bin cibo-rust-api
fi
if [[ ${1:-} != --snapshot ]]; then
  case ${1:-all} in all|--review|--no-sockets|--node|--rust|--rust-only|--transition) ;; *) echo 'Usage: test-mac.command [--transition|--native|--rust-only|--node|--rust|--no-sockets|--review]'; exit 2;; esac
  tmp=$(mktemp -d /tmp/cibo-mac.XXXXXXXX)
  echo "Log $tmp/test.log"
  env -i HOME="$HOME" PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
    LANG=en_US.UTF-8 TMPDIR=/tmp DOCKER_CONTEXT=desktop-linux \
    /bin/bash scripts/test-mac.command --snapshot "$tmp" "${1:-all}" 2>&1 | tee "$tmp/test.log"
  exit 0
fi
dir=$2
mode=$3
[[ $dir =~ ^/tmp/cibo-mac\.[a-zA-Z0-9]{8}$ && -d $dir && ! -L $dir ]]
mkdir "$dir/work"
trap 'rc=$?; rm -rf "$dir/work"; echo "RESULT=$rc mode=$mode elapsed=${SECONDS}s log=$dir/test.log"' EXIT
git rev-parse --short HEAD
if [[ $mode != --rust-only ]]; then
  for node in /opt/homebrew/opt/node@24/bin/node "$(command -v node || true)" "$HOME"/.npm/_npx/*/node_modules/node/bin/node; do
    if [[ -x $node && $("$node" -v) == v24.* ]]; then export PATH="$(dirname "$node"):$PATH"; break; fi
  done
  [[ $(node -v) == v24.* ]] || { echo 'Node.js 24 required'; exit 1; }
  node -v
fi
# Include edits and new source files, never copy .env, Git metadata, caches or credentials.
git ls-files -co --exclude-standard -z -- package.json package-lock.json apps/api/{src,extraction/hwpx_copy.py,fixtures,migrations,package.json,tsconfig.json} \
  apps/web/package.json apps/rust-api/{Cargo.toml,Cargo.lock,src,core,tests} scripts/recovery/{storage.mjs,storage.d.mts} scripts/load/{surface,reference-query}.mjs scripts/contracts apps/api/compat scripts/{check-migrations.sh,check-native-backup.sh,migrate.psql} compose.yml scripts/recovery/{compare-plans,server-worker,archive-management,state,restore-snapshot}.mjs \
  deploy/tests/test_release_pressure.py deploy/tests/test_resources.py deploy/{api-release.py,.env.example,compose.yml,compose.rust.yml,compose.backup.yml,storage/compose.yml,storage/.env.example} |
  rsync -a --from0 --files-from=- ./ "$dir/work/"
if [[ -d node_modules ]]; then ln -s "$PWD/node_modules" "$dir/work/node_modules"; fi
cd "$dir/work"
node_tests() (
  set -e
  [[ -d node_modules ]] || npm ci --ignore-scripts --prefer-offline --no-audit --no-fund
  python3 deploy/tests/test_release_pressure.py
  python3 deploy/tests/test_resources.py
  npm run build -w @cibo/api
  node scripts/load/surface.mjs --application
  if [[ $mode == --no-sockets ]]; then
    echo 'PARTIAL: no Rust or socket tests (app.test.ts, mybox-web.test.ts)'
    cd apps/api
    node --import tsx --test 'src/!(*.integration|*.acceptance|*.fixture|app|mybox-web).test.ts'
  else
    npm test -w @cibo/api
  fi
)
rust_tests() (
  set -e
  cd apps/rust-api
  docker version --format 'Docker Desktop {{.Server.Version}}'
  # Network is used only while preparing the toolchain and locked dependencies.
  docker build --quiet -t cibo-rust-mac:local -f - . <<'BUILD'
FROM rust:1-trixie
RUN rustup component add rustfmt clippy && rustup target add wasm32-unknown-unknown
WORKDIR /work
COPY Cargo.lock Cargo.toml ./
RUN mkdir src && touch src/main.rs && cargo fetch --locked
BUILD
  if [[ $mode == --transition ]]; then
    docker run --rm --network none --mount "type=bind,source=$PWD,target=/work" \
      --mount type=volume,source=cibo-mac-debug-v1,target=/cache \
      -e CARGO_TARGET_DIR=/cache -e CARGO_PROFILE_TEST_DEBUG=0 -e CARGO_PROFILE_DEV_DEBUG=0 -e CARGO_NET_OFFLINE=true \
      cibo-rust-mac:local sh -ec '
        cargo test --locked --bin cibo-rust-api
        cargo build --locked --bin cibo-rust-api
        cargo fmt --check
      ' || exit 1
    exit 0
  fi
  if [[ $mode == --rust-only ]]; then
    docker run --rm --network none --mount "type=bind,source=$PWD,target=/work" \
      --mount type=volume,source=cibo-mac-debug-v1,target=/cache \
      -e CARGO_TARGET_DIR=/cache -e CARGO_PROFILE_TEST_DEBUG=0 -e CARGO_NET_OFFLINE=true \
      cibo-rust-mac:local sh -ec 'cargo fmt --check && cargo test --locked --bin cibo-rust-api'
    exit 0
  fi
  if [[ $mode == --review ]]; then
    # Generate a reviewable patch from the disposable copy only.
    cp -R src original
    docker run --rm --network none --mount "type=bind,source=$PWD,target=/work" cibo-rust-mac:local cargo fmt
    diff -ru original src > "$dir/rustfmt.patch" || [[ $? == 1 ]]
    echo "Review patch $dir/rustfmt.patch"
  fi
  docker run --rm --network none --mount "type=bind,source=$PWD,target=/work" \
    --mount type=volume,source=cibo-mac-debug-v1,target=/cache \
    -e CARGO_TARGET_DIR=/cache -e CARGO_PROFILE_TEST_DEBUG=0 -e CARGO_NET_OFFLINE=true \
    cibo-rust-mac:local sh -ec '
      rustc -V
      cargo fmt --check
      mkdir -p target
      rustc --edition 2021 --target wasm32-unknown-unknown --crate-type cdylib -O core/lib.rs -o target/core.wasm
      cargo clippy --locked --tests --no-deps -- -D warnings
      cargo test --locked --bin cibo-rust-api
    '
  node core/check.mjs
)
if [[ $mode == all || $mode == --review ]]; then
  rust_tests & pid=$!
  rc=0
  node_tests & node_pid=$!
  wait "$node_pid" || rc=1
  wait "$pid" || rc=1
  exit "$rc"
elif [[ $mode == --transition ]]; then
  rc=0
  rust_tests & pid=$!
  node_tests & reference_pid=$!
  if wait "$pid"; then
    bash scripts/check-migrations.sh --rust || rc=1
    node scripts/recovery/compare-plans.mjs --docker || rc=1
  else
    rc=1
  fi
  if wait "$reference_pid"; then
    node apps/api/compat/check-migrations.mjs || rc=1
    node apps/api/compat/export-comparison.mjs || rc=1
    node apps/api/compat/export-indexing.mjs || rc=1
  else
    rc=1
  fi
  exit "$rc"
elif [[ $mode == --rust || $mode == --rust-only ]]; then
  rust_tests
else
  node_tests
fi
