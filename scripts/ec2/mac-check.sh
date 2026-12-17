#!/usr/bin/env bash
# scripts/ec2/mac-check.sh [warm] [TARGET...] [-- LINT_ARGS...] — `cargo clippy --all-targets` for
# the macOS targets, on the Linux builder, check-only, without Apple's SDK.
#
#   scripts/ec2/builder.sh --pool my-stream run --head "bash scripts/ec2/mac-check.sh"
#   ... "bash scripts/ec2/mac-check.sh aarch64-apple-darwin"            one target (default: both)
#   ... "bash scripts/ec2/mac-check.sh -- -W clippy::pedantic"          lint arguments (default: -D warnings)
#   ... "bash scripts/ec2/mac-check.sh warm"                            build it, whatever the verdict (pool.sh bake)
#   DIBS_MAC_CHECK_JSON=FILE                                          cargo's JSON messages, diagnostics included, in FILE
#
# What it checks: rustc type-checks and clippy lints every crate for aarch64-apple-darwin and
# x86_64-apple-darwin, the `cfg(target_os = "macos")` code included, which a Linux clippy never
# compiles. A check build links nothing, so no macOS library or framework is needed for that.
#
# What would need Apple's SDK is the native code the build scripts compile: the C in libsqlite3-sys
# (bundled SQLite), aws-lc-sys and objc2-exception-helper, and the Swift bridge (build.rs's
# compile_swift_bridge, through `xcrun swiftc`). Apple's licence allows its SDK only on Apple-branded
# hardware, so here it is never downloaded or used. The build scripts get stand-ins instead
# (scripts/ec2/xcheck/): an `xcrun` that names a directory of ours as the SDK (it holds one JSON file
# we write, nothing of Apple's), a `cc` and a `swiftc` that write empty objects and libraries, and an
# `ar` that writes empty archives. Only `xcrun` is on PATH; the others are reached through
# CC_/CXX_/AR_<macOS target>, so the host's build scripts and proc-macros are compiled and linked by
# the real toolchain. The macOS targets' linker is `no-link`, which fails: nothing links. The sys
# crates' Rust bindings are their own pre-generated ones, so no bindgen and no headers are needed.
#
# What it cannot catch: anything in native code or at link time — the Swift bridge itself, a missing
# framework or symbol, a weak link. Those stay the Mac's: the release gate's Mac clippy and Mac-only
# tests, and release.sh's signed build.
#
# The check builds into the tree's own target (src-tauri/target/<triple>/), and records what it used
# for scripts/lib/target-sweep.mjs, as gates.sh records clippy and the tests, so the sweep keeps the
# units it uses and deletes the ones it stopped using.
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -f ~/.cargo/env ] && . ~/.cargo/env
[ "$(uname -s)" = Linux ] || { echo "mac-check: this is for the Linux builder; on the Mac, use scripts/target-budget.sh cargo clippy" >&2; exit 2; }

warm=0
[ "${1:-}" = warm ] && { warm=1; shift; }
targets=()
while [ $# -gt 0 ] && [ "$1" != -- ]; do targets+=("$1"); shift; done
[ "${1:-}" = -- ] && shift
lint=("$@")
[ ${#lint[@]} -gt 0 ] || lint=(-D warnings)
[ ${#targets[@]} -gt 0 ] || targets=(aarch64-apple-darwin x86_64-apple-darwin)

stubs="$PWD/scripts/ec2/xcheck"
export PATH="$stubs/bin:$PATH" CARGO_INCREMENTAL=0 CARGO_TERM_COLOR=never
export DIBS_XCHECK_SDK="$PWD/src-tauri/target/xcheck-sdk"
mkdir -p "$DIBS_XCHECK_SDK"
# build.rs names the SDK's SDKSettings.json for cargo; a name that does not exist would re-run it on
# every build. This one is ours and says so.
# Written only when it differs: a new mtime would re-run build.rs, and recompile dibs, every time.
note='{"note": "a stand-in directory for check-only macOS builds on Linux (scripts/ec2/mac-check.sh); not an Apple SDK"}'
[ "$(cat "$DIBS_XCHECK_SDK/SDKSettings.json" 2>/dev/null)" = "$note" ] || printf '%s\n' "$note" >"$DIBS_XCHECK_SDK/SDKSettings.json"
args=()
for t in "${targets[@]}"; do
  case "$t" in aarch64-apple-darwin | x86_64-apple-darwin) ;; *) echo "mac-check: '$t' is not a macOS target" >&2; exit 2 ;; esac
  lower="${t//-/_}"
  upper="$(printf '%s' "$lower" | tr '[:lower:]' '[:upper:]')"
  export "CC_$lower=$stubs/cc" "CXX_$lower=$stubs/cc" "AR_$lower=$stubs/ar" "CARGO_TARGET_${upper}_LINKER=$stubs/no-link"
  args+=(--target "$t")
done
# The deployment target the app ships for (tauri.conf.json's minimumSystemVersion, build.rs's
# SWIFT_DEPLOYMENT_TARGET), so rustc's cfgs and the stand-ins see what the Mac's build sees.
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-13.0}"
rustup target add aarch64-apple-darwin x86_64-apple-darwin >/dev/null 2>&1 || true

# Diagnostics render on stderr as usual, and the JSON is only the units used, for the sweep; unless
# the caller keeps the JSON, when it wants the diagnostics as data (`json` puts them in it instead).
json="${DIBS_MAC_CHECK_JSON:-$(mktemp /tmp/mac-check.XXXXXX)}"
format=json-render-diagnostics
[ -z "${DIBS_MAC_CHECK_JSON:-}" ] || format=json
echo "mac-check: cargo clippy --all-targets ${args[*]} -- ${lint[*]}" >&2
rc=0
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets "${args[@]}" --message-format="$format" \
  -- "${lint[@]}" >"$json" || rc=$?
node scripts/lib/target-sweep.mjs record src-tauri/target mac-check "$json" >&2 || true
[ -n "${DIBS_MAC_CHECK_JSON:-}" ] || rm -f "$json"
if [ $warm = 1 ]; then
  echo "mac-check: warm (exit $rc)" >&2
  exit 0
fi
[ $rc = 0 ] && echo "mac-check: clean for ${targets[*]}" >&2
exit $rc
