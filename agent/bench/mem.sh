#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
# Isolate memory sampling from unrelated tests and always use synthetic credentials.
cargo test --release --offline volume_memory -- --nocapture --test-threads=1
