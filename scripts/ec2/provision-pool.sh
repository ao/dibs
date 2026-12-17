#!/usr/bin/env bash
# What a pool builder has beyond the shared builder's toolchain (scripts/ec2/provision-linux.sh).
# Runs as root through SSM, after it, from scripts/ec2/pool.sh. Idempotent.
set -euo pipefail
sudo -u builder -H bash -s <<'BUILDER'
set -euo pipefail
. ~/.cargo/env
# The standard library for the two macOS targets, for scripts/ec2/mac-check.sh. It is the Rust
# project's own (MIT/Apache-2.0), from rustup; nothing of Apple's — no SDK, no headers, no
# toolchain — is downloaded or used.
rustup target add --toolchain 1.99.0 aarch64-apple-darwin x86_64-apple-darwin >/dev/null
BUILDER
echo "pool extras provisioned"
