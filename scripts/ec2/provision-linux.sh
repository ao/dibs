#!/usr/bin/env bash
# Provision the Linux build host (Ubuntu 24.04, x86_64) for Dibs's gates. Runs as root through
# SSM, from `scripts/ec2/builder.sh provision`. Idempotent: a second run changes nothing.
#
# The package list is CI's (`.github/workflows/rust-gates.yml`), plus what `gates.sh` and the
# tests use. The toolchain is pinned to 1.99.0 for the reason given in that workflow. Builds run as
# `builder`, never root, because six tests prove that writes are refused and root ignores
# permission bits.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

if ! dpkg -s libwebkit2gtk-4.1-dev >/dev/null 2>&1; then
  apt-get update -q
  apt-get install -y -q --no-install-recommends \
    libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev \
    libssl-dev build-essential pkg-config cmake perl rsync curl ca-certificates unzip xz-utils git
fi

if ! command -v aws >/dev/null; then
  tmp="$(mktemp -d)"
  curl -fsSL https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip -o "$tmp/awscli.zip"
  unzip -q "$tmp/awscli.zip" -d "$tmp" && "$tmp/aws/install" >/dev/null
  rm -rf "$tmp"
fi

# Node 24, as CI uses.
NODE=v24.11.0
if [ "$(/usr/local/bin/node --version 2>/dev/null)" != "$NODE" ]; then
  curl -fsSL "https://nodejs.org/dist/$NODE/node-$NODE-linux-x64.tar.xz" | tar -xJ -C /usr/local --strip-components=1
fi

id builder >/dev/null 2>&1 || useradd -m -s /bin/bash builder

# Playwright's system libraries for WebKit and Chromium (the BDD suite and the site screenshots),
# and pngquant for the screenshots. `install-deps` needs root, so it lives here, at the version
# package.json pins.
command -v pngquant >/dev/null || apt-get install -y -q --no-install-recommends pngquant
if [ ! -f /var/lib/dibs-playwright-deps ]; then
  npx -y playwright@1.61.1 install-deps webkit chromium
  touch /var/lib/dibs-playwright-deps
fi

# A 16 MB filesystem anyone may write to, for the chaos tests' "disk full" cases — mounted at
# every boot through fstab.
mkdir -p /mnt/tiny
grep -q '^tmpfs /mnt/tiny ' /etc/fstab || echo 'tmpfs /mnt/tiny tmpfs size=16m,mode=1777 0 0' >> /etc/fstab
mountpoint -q /mnt/tiny || mount /mnt/tiny

sudo -u builder -H bash -s <<'EOF'
set -euo pipefail
if [ ! -x ~/.cargo/bin/rustup ]; then
  curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none >/dev/null
fi
. ~/.cargo/env
rustup toolchain install 1.99.0 --profile minimal --component clippy >/dev/null
rustup default 1.99.0 >/dev/null
# cargo-fuzz needs a nightly compiler (libFuzzer's sanitizer flags); the gates stay on 1.99.0.
rustup toolchain install nightly --profile minimal >/dev/null
[ -x ~/.cargo/bin/cargo-fuzz ] || cargo install cargo-fuzz --locked >/dev/null 2>&1
# The browsers themselves, as the user that runs them.
(cd /tmp && npx -y playwright@1.61.1 install webkit chromium >/dev/null)
mkdir -p ~/work
rustc -V; node --version
EOF
echo "provisioned"
