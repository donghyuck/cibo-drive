set -eu
rustup target add wasm32-unknown-unknown
mkdir -p target
rustc --edition 2021 --target wasm32-unknown-unknown --crate-type cdylib -O core/lib.rs -o target/core.wasm
node core/check.mjs
