#!/usr/bin/env bash
# Dibs's Linux builds and gates, in the developer's own running devops container.
#
#   scripts/devops-container.sh provision        # idempotent: make the container able to build Dibs
#   scripts/devops-container.sh gates            # clippy, cargo test, tsc, vitest, contracts — on the working tree
#   scripts/devops-container.sh gates --head     # the same, on `git archive HEAD`
#   scripts/devops-container.sh run <cmd...>     # any command, in this checkout's copy (npx vitest run …)
#
# Why a container at all: on a Mac whose endpoint security software scans every file a host build
# writes, a cargo target, which is gigabytes of small files, is slow to build and slower to delete. The build happens in the container's own filesystem —
# never in its /src bind mount, which is the host's disk.
#
# Why *this* container: it is the one the developer runs (`docker run --rm -it -v ~/src:/src
# ataiva/devops-image`), so nothing here builds or stores an image of its own. It was started with
# `--rm`, so everything `provision` installs is gone when its shell exits; `gates` provisions first
# when it finds the container bare.
#
# It is Alpine (musl) on x86_64 under emulation, which is why provisioning is more than `apk add`:
# GTK has to link dynamically (`-crt-static`, for rustdoc too), the instance tests need a
# standalone `sleep` (busybox and coreutils are both multi-call binaries), and builds run as a
# non-root `builder` because six tests prove refused writes and root ignores permission bits.
#
# What cannot run here: Playwright (its browsers need glibc), the .app bundle, codesign,
# scripts/release.sh, ./run.sh signed and the #[cfg(target_os = "macos")] tests. Those run on the
# Mac or in GitHub Actions (rust-gates.yml's macOS lane, web-gates.yml's BDD job, screenshots.yml).
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$PWD"
NAME="$(basename "$ROOT" | tr -c 'A-Za-z0-9_.-\n' '-')"
RUST=1.99.0

container() {
  if [ -n "${DIBS_CONTAINER:-}" ]; then echo "$DIBS_CONTAINER"; return; fi
  local found
  found="$(docker ps --filter ancestor=ataiva/devops-image --format '{{.Names}}' | head -1)"
  [ -n "$found" ] || { echo "no running ataiva/devops-image container (set DIBS_CONTAINER)" >&2; exit 1; }
  echo "$found"
}

provisioned() { docker exec -u builder "$1" sh -c 'test -x ~/.cargo/bin/cargo && test -x ~/dibs-gates.sh && test -x /usr/local/bin/sleep-standalone' 2>/dev/null; }

provision() {
  local ctr="$1"
  echo "==> provisioning $ctr" >&2
  docker exec "$ctr" sh -c '
    set -e
    apk add -q bash build-base pkgconf curl rsync perl cmake linux-headers glib-dev gtk+3.0-dev \
      webkit2gtk-4.1-dev libsoup3-dev libayatana-appindicator-dev librsvg-dev xdotool-dev \
      openssl-dev coreutils procps-ng tzdata
    id builder >/dev/null 2>&1 || adduser -D -u 1000 -s /bin/bash builder
    [ -e /usr/bin/true ] || ln -s /bin/true /usr/bin/true
  '
  docker exec -i "$ctr" sh -c 'cat > /tmp/sleep-standalone.c && gcc -O2 -o /usr/local/bin/sleep-standalone /tmp/sleep-standalone.c && ln -sf /usr/local/bin/sleep-standalone /bin/sleep && rm /tmp/sleep-standalone.c' \
    < scripts/container/sleep-standalone.c
  docker exec -u builder "$ctr" bash -c "
    set -e
    [ -x ~/.cargo/bin/cargo ] || curl -sSf https://sh.rustup.rs | sh -s -- -y -q --profile minimal --default-toolchain $RUST -c clippy >/dev/null
    mkdir -p ~/.cargo
    printf '[build]\nrustflags = [\"-C\", \"target-feature=-crt-static\"]\nrustdocflags = [\"-C\", \"target-feature=-crt-static\"]\n[profile.dev]\nincremental = false\n' > ~/.cargo/config.toml
  "
  install_gates "$ctr"
}

# Every run, not only at provisioning: the container outlives many checkouts, and a gate script
# that changed in the repo (vitest's worker cap, 2026-10-20) would otherwise keep running stale.
# Written beside and renamed over, never truncated in place: another stream's gate may be
# executing the old copy right now, and bash reads a script as it runs.
install_gates() { docker exec -i -u builder "$1" sh -c 't=$(mktemp ~/.dibs-gates.XXXXXX) && cat > "$t" && chmod 755 "$t" && mv -f "$t" ~/dibs-gates.sh' < scripts/container/gates.sh; }

source_tar() {
  if [ "${1:-}" = --head ]; then
    git archive HEAD
  else
    # COPYFILE_DISABLE: without it macOS tar ships `._*` AppleDouble files, which vitest then
    # collects as broken test files.
    COPYFILE_DISABLE=1 tar -c --exclude=./node_modules --exclude=./src-tauri/target --exclude=./.git --exclude=./release .
  fi
}

ctr="$(container)"
case "${1:-}" in
  provision) provision "$ctr" ;;
  gates)
    provisioned "$ctr" || provision "$ctr"
    install_gates "$ctr"
    source_tar "${2:-}" | docker exec -i -u builder "$ctr" /home/builder/dibs-gates.sh "$NAME" gates
    ;;
  run)
    shift
    provisioned "$ctr" || provision "$ctr"
    install_gates "$ctr"
    source_tar | docker exec -i -u builder "$ctr" /home/builder/dibs-gates.sh "$NAME" "$@"
    ;;
  *) sed -n '2,7p' "$0" >&2; exit 2 ;;
esac
