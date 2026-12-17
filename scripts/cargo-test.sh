#!/usr/bin/env bash
# Run the Rust suite with one spelling of macOS's temporary directory.
#
# macOS exposes the same folder as /var/folders/… and /private/var/folders/…. SQLite's immutable
# URI mode and tests that compare reported paths cannot safely mix those spellings: on this machine
# a plain `cargo test` produced 42 false failures, all of which passed with the real path. The one
# test that proves Dibs handles both spellings constructs both itself; the rest get one stable root.
set -euo pipefail

cd "$(dirname "$0")/.."

if [ "$(uname -s)" = Darwin ]; then
  candidate="${TMPDIR:-/tmp}"
  if [ ! -d "$candidate" ]; then
    echo "cargo-test: TMPDIR is not a directory: $candidate" >&2
    exit 2
  fi
  TMPDIR="$(cd -P "$candidate" && pwd -P)"
  export TMPDIR
fi

exec cargo test --manifest-path src-tauri/Cargo.toml "$@"
