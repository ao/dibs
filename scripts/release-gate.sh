#!/usr/bin/env bash
# scripts/release-gate.sh: everything a release has to pass, earned by one commit.
#
#   bash scripts/release-gate.sh                              # from a clean tree, on the Mac
#   DIBS_OWNER_WAITING=1 bash scripts/release-gate.sh       # the Mac's builds at normal priority
#   DIBS_GATE_BASELINE=v0.2.1 bash scripts/release-gate.sh  # compare with that baseline
#   DIBS_GATE_FANOUT=1 bash scripts/release-gate.sh         # every step at once (below); opt-in
#   DIBS_BUILDER=docker:dibs-gate bash scripts/release-gate.sh  # the EC2 steps in a container here
#   DIBS_GATE_DRY_RUN=1 bash scripts/release-gate.sh        # the plan below, and nothing run
#   DIBS_GATE_RESUME=0 bash scripts/release-gate.sh         # from step 1, whatever ran before
#
# Where "EC2" is written below, DIBS_BUILDER=docker:NAME puts the same step, the same command, in a
# container on this Mac instead (scripts/container/local-builder.sh), which needs no AWS network.
# Serial only: the fan-out's builders are EC2's. The EC2 builders are in the account DIBS_EC2_PROFILE
# names (scripts/ec2/builder.sh). The stamp records which builder ran the Linux steps.
#
# On success it writes release/v<version>/GATE-PASSED, naming the commit; scripts/release.sh
# refuses to run without one for HEAD. A stamp already there is deleted first, so a gate that
# fails leaves none. The first step that fails stops the gate. Each step's output is in
# release/v<version>/gate/.
#
# Before step 1, the plan (scripts/lib/gate-plan.mjs, which says why; DIBS_GATE_DRY_RUN=1 prints it
# and stops, deleting nothing):
#   - resume. gate/progress holds the run's key, the commit, the version, the baseline and its
#     commit, DIBS_GATE_FUZZ_SECONDS, DIBS_GATE_FUZZ_ALL, DIBS_GATE_MAC_MIN and DIBS_BUILDER, and a
#     line for each step as it passes. A run whose key is an earlier run's in every field carries
#     the steps that run passed, up to the first it did not, with their logs and what later steps
#     read of them (gate/run/), and starts at that step. Any other run starts at step 1: another
#     commit (even an amend that changes nothing: the stamp names a commit), another setting, an
#     earlier run that passed every step, or DIBS_GATE_RESUME=0. A dirty tree is refused before any
#     plan, as it always was, and the earlier progress is left as it is. The stamp's `resumed=`
#     names the carried steps. 0.5.1 took seven runs, and each started again at step 1;
#   - the disk, once, for the steps left: this Mac against target-budget.sh's build guard (30 GB) when
#     a Mac step is left (on the container route, also against the builder's 20, the container's disk
#     being this Mac's), and the builder against its 20 GB in one call before step 1. Then every
#     step's own guard is lowered to a floor (10 GB) for the rest of the run, so a run that had room
#     at its start is not stopped hours in: 0.5.1's run 2 stopped at step 6 with 27 GB free, run 6 at
#     step 5 with 15. The fan-out's pool builders keep their own guard: each runs one step.
#
# The steps, cheapest to fail first:
#   1. the EC2 gates (`scripts/ec2/builder.sh gates --head`): clippy -D warnings, cargo test, tsc,
#      vitest, the contracts gate (the bindings and src/fixtures/*.json, compared with what Rust
#      writes, from a copy taken before anything regenerated them), the name check
#      (scripts/check-name.mjs, over the whole tree), the dash check (scripts/check-dashes.mjs,
#      the same), and the licence check
#      (`scripts/oss/licences.mjs --check`: the inventory matches the lock files, and every
#      shipped dependency's licence can ship);
#   2. the record (`scripts/baseline-record.sh` on EC2, at HEAD): every Rust and vitest test by
#      name, tier 1 per scenario, the chaos suites at full strength, the fuzz target list, and the
#      website screenshot spec, and then
#   3. `scripts/baseline-compare.mjs compare` against baselines/<baseline>/, with
#      baselines/allowlist.json: a test or scenario that passed there must pass here; and every
#      suite the record ran must have exited 0;
#   4. a fuzz pass, DIBS_GATE_FUZZ_SECONDS (300) per target, over the targets touched since the
#      baseline's commit (`scripts/lib/fuzz-touched.mjs`; DIBS_GATE_FUZZ_ALL=1 for every one), on
#      EC2 (`scripts/fuzz-gate.sh`), failing on any crash, timeout or out-of-memory, and freeing its
#      build cache (about 11 GB) when the pass ends;
#   4b. sync's deep convergence runs on EC2 (`tests/sync_convergence.rs`' three `…_deep` tests):
#      400,000 resume-point partitions, 100,000 worlds of 3-5 Macs, and 100,000 more with every Mac
#      pruning what it erased, bounded by those fixed counts and fixed seeds, never a clock, and
#      all three must run and pass;
#   5. on this Mac, through the machine-wide build slot: `cargo clippy --all-targets -D warnings`,
#      then the library tests only macOS has, the Mac's `--list` less the Linux record's
#      (`scripts/lib/mac-only-tests.mjs`), at least DIBS_GATE_MAC_MIN (40) of them, one thread;
#   6. on this Mac, the script tests only macOS can run (`mac-js`): every file
#      `scripts/lib/mac-js-tests.mjs` lists, under this checkout's vitest (so `npm ci` first), each
#      test the Linux record skipped in them passed here, bar the blocks that need the release
#      identity, which run when their variables are set, and at least DIBS_GATE_MAC_JS_MIN (25) of
#      them. The 0.5.1 final review's F6: install.sh shipped without its own suite having run.
#
# The fan-out, DIBS_GATE_FANOUT=1. The serial order above is the default; this is opt-in. The
# same steps, the same commands and the same checks, started at once rather than one after another:
#   - the EC2 gates, the record, the fuzz pass and each of the three deep runs on a pool builder of
#     its own (scripts/ec2/pool.sh, `g-<worktree>-<step>`), not the shared builder. Each deep run is
#     one proptest runner on one thread, yet on builders of their own they took 323, 1,527 and
#     1,580 s, and the serial gate's one process running all three took 2,477 s (2026-10-30, the
#     same commit, c7i.8xlarge): the deep runs are the fan-out's longest step, and splitting them
#     takes about 11 minutes off it. DIBS_GATE_DEEP_SPLIT=1 runs them together on one builder:
#     two builders and about $0.43 a run fewer, for those 11 minutes;
#   - the Mac's clippy, then its test build and list, here at the same time; the run of the
#     macOS-only tests waits for the record, whose Linux list it subtracts, and so does the compare
#     (and, with DIBS_GATE_FUZZ_ALL=1, the fuzz pass, which takes its targets from the record);
#   - the verdict is the serial gate's. The steps are judged in the serial order: the gate fails at
#     the first step in that order that failed, as soon as every step before it has passed, and stops
#     the rest. So it names the step the serial gate would have stopped at; its logs are the serial
#     gate's gate/<n>-<step>.log, numbered the same way; and its stamp is the serial gate's line for
#     line (`steps=` in the serial order), passed_at aside. What it adds is gate/fan/ (every step's
#     own log and seconds) and gate/fanout.txt (the wall time, each step's, and each builder's cost);
#   - each builder is terminated when its step ends (DIBS_GATE_KEEP_POOL=1 leaves a passing gate's
#     builders to their 30-minute idle watchdog, for a re-run on warm targets), and every one still
#     up when the gate fails or is interrupted.
# It needs as many pool builders as it has EC2 steps (six; four with DIBS_GATE_DEEP_SPLIT=1) under
# DIBS_POOL_MAX; a launch past the cap waits for a builder to go (scripts/ec2/pool.sh).
#
# The Mac's builds use one persistent target directory, DIBS_MAC_TARGET_DIR
# ($DIBS_SCRATCH/mac-build/target, as scripts/target-budget.sh resolves it), so no worktree pays for a
# cold one. They run under
# `taskpolicy -b` (background priority) unless DIBS_OWNER_WAITING=1 says the owner is waiting.
#
# What it never does: build or sign the release, push, or touch an installed copy. The smoke
# launch and the weak-link check need the signed universal build, so they are release.sh's.
#
# Bash 3.2.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"

die() {
  printf '\nrelease-gate: %s\n' "$*" >&2
  exit 1
}
say() { printf '%s\n' "$*"; }

DRY="${DIBS_GATE_DRY_RUN:-0}"
# A dry run prints the plan and runs nothing, so it runs anywhere: its tests run on a Linux builder.
[ "$DRY" = 1 ] || [ "$(uname -s)" = Darwin ] || die "the gate's last step runs on macOS; this is $(uname -s)."
command -v cargo >/dev/null 2>&1 || PATH="/opt/homebrew/opt/rustup/bin:$PATH"
tools="git node"
if [ "$DRY" != 1 ]; then
  tools="$tools cargo"
  # The container route asks AWS for nothing (scripts/ec2/builder.sh hands it over before lib.sh).
  case "${DIBS_BUILDER:-}" in docker:*) ;; *) tools="$tools aws" ;; esac
fi
for tool in $tools; do command -v "$tool" >/dev/null 2>&1 || die "'$tool' is not on PATH."; done

# Before any plan: a dirty tree is refused, dry run or not, and an earlier run's progress is left
# exactly as it was, so the same commit resumes once the tree is clean again.
dirty="$(git status --porcelain)"
[ -z "$dirty" ] || die "the tree has uncommitted changes; a gate passed over them would vouch for no commit:
$(printf '%s\n' "$dirty" | head -n 20)"
SHA="$(git rev-parse HEAD)"
VERSION="$(node scripts/lib/release-manifest.mjs version src-tauri/Cargo.toml package.json src-tauri/tauri.conf.json)" ||
  die "the version is not in one place (above)."
printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.]+)?$' || die "version '$VERSION' is not a plain semantic version."
TAG="v$VERSION"
OUT="$ROOT/release/$TAG"
GATE="$OUT/gate"
[ ! -e "$OUT/SHA256SUMS" ] || die "$TAG was already cut ($OUT/SHA256SUMS exists)."

# The newest baseline older than this version, unless one is named.
BASE="${DIBS_GATE_BASELINE:-$(node -e '
const [tag, dirs] = [process.argv[1], process.argv.slice(2)];
const key = (t) => t.replace(/^v/, "").split(/[.+-]/).slice(0, 3).map(Number);
const older = (a, b) => { const [x, y] = [key(a), key(b)]; for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]; return false; };
const found = dirs.map((d) => d.replace(/\/$/, "").split("/").pop()).filter((t) => /^v\d+\.\d+\.\d+/.test(t) && older(t, tag));
found.sort((a, b) => (older(a, b) ? -1 : older(b, a) ? 1 : 0));
if (found.length) console.log(found[found.length - 1]);' "$TAG" baselines/*/)}"
[ -n "$BASE" ] && [ -f "baselines/$BASE/meta.json" ] || die "no baseline older than $TAG under baselines/ (record one with scripts/baseline-record.sh)."
BASE_COMMIT="$(node -e 'console.log(require(process.argv[1]).commit)' "$ROOT/baselines/$BASE/meta.json")"
git cat-file -e "$BASE_COMMIT^{commit}" 2>/dev/null || die "the baseline's commit $BASE_COMMIT is not in this repository."
ALLOW="baselines/allowlist.json"
FUZZ_SECONDS="${DIBS_GATE_FUZZ_SECONDS:-300}"
if [ "${DIBS_GATE_FANOUT:-0}" = 1 ]; then
  case "${DIBS_BUILDER:-}" in
    docker:*) die "the fan-out launches EC2 pool builders; with DIBS_BUILDER=$DIBS_BUILDER run the serial gate." ;;
  esac
fi

# ── the plan: which steps, which an earlier run already passed, and the disk ──────────────────
# The steps, in the serial order. The fuzz pass is a step when a target is touched since the
# baseline's commit (which git answers now), and always with DIBS_GATE_FUZZ_ALL=1, whose targets are
# the record's.
touched=""
if [ "${DIBS_GATE_FUZZ_ALL:-0}" = 1 ]; then
  STEPS="ec2-gates record compare fuzz sync-deep mac-clippy mac-tests mac-js"
else
  touched="$(node scripts/lib/fuzz-touched.mjs "$BASE_COMMIT" HEAD)"
  STEPS="ec2-gates record compare${touched:+ fuzz} sync-deep mac-clippy mac-tests mac-js"
fi
MAC_JS_MIN="${DIBS_GATE_MAC_JS_MIN:-25}"
# The run's key: the commit, and every setting that changes what a passed step proved
# (scripts/lib/gate-plan.mjs). An earlier run of this version's gate with the same key, in
# gate/progress, is resumed at the first step it did not pass; any other starts over.
KEYFILE="$(mktemp "${TMPDIR:-/tmp}/release-gate-key.XXXXXX")"
trap 'rm -f "$KEYFILE"' EXIT
{
  echo "commit=$SHA"
  echo "version=$VERSION"
  echo "baseline=$BASE"
  echo "baseline_commit=$BASE_COMMIT"
  echo "fuzz_seconds=$FUZZ_SECONDS"
  echo "fuzz_all=${DIBS_GATE_FUZZ_ALL:-0}"
  echo "mac_min=${DIBS_GATE_MAC_MIN:-40}"
  echo "mac_js_min=$MAC_JS_MIN"
  echo "linux_builder=${DIBS_BUILDER:-shared}"
} >"$KEYFILE"
# shellcheck disable=SC2086 # step names have no spaces
plan="$(node scripts/lib/gate-plan.mjs resume "$GATE/progress" "$KEYFILE" $STEPS)"
CARRIED="$(printf '%s\n' "$plan" | sed -n 's/^carried=//p')"
TO_RUN="$(printf '%s\n' "$plan" | sed -n 's/^run=//p')"
WHY="$(printf '%s\n' "$plan" | sed -n 's/^why=//p')"
carried() { case " $CARRIED " in *" $1 "*) return 0 ;; esac; return 1; }

# The files under gate/ a resumed run keeps: the progress, and each carried step's log and what a
# later step reads of it. Step n's log is gate/<n>-<step>.log in both the serial gate and the fan-out.
gate_keep() {
  local s i=0
  echo progress
  for s in $STEPS; do
    i=$((i + 1))
    carried "$s" || continue
    echo "$i-$s.log"
    case "$s" in
      record) echo run ;;
      fuzz) echo fuzz-targets.txt ;;
      sync-deep) echo sync-deep.txt ;;
    esac
  done
}

# The disk, once, for the steps left to run; then each step's own guard is lowered to the floor
# (scripts/lib/gate-plan.mjs says why). The fan-out's builders keep their own guard: each runs one step.
case "${DIBS_BUILDER:-}" in docker:*) route=docker ;; *) route=ec2 ;; esac
[ "${DIBS_GATE_FANOUT:-0}" != 1 ] || route=fanout
# shellcheck disable=SC2086
disk="$(node scripts/lib/gate-plan.mjs disk "$route" $TO_RUN)"
FLOOR="$(printf '%s\n' "$disk" | sed -n 's/^floor=//p')"
mac_free() { df -Pk "$HOME" | awk 'NR == 2 { printf "%d", $4 / 1048576 }'; }

say "release-gate: Dibs $VERSION at $SHA, against baseline $BASE ($BASE_COMMIT). Logs: $GATE"
say "release-gate: $WHY."
if [ "$DRY" = 1 ]; then
  say "  carried: ${CARRIED:-(none)}"
  say "  to run:  $TO_RUN"
  if [ -n "$CARRIED" ]; then say "  keeps:   $(gate_keep | sed "s|^|gate/|" | tr '\n' ' ')"; fi
  printf '%s\n' "$disk" | sed -n 's/^check=//p' | while read -r where gb why; do
    if [ "$where" = mac ]; then
      say "  disk:    this Mac, $gb GB free for $why ($(mac_free) GB now)"
    else
      say "  disk:    the builder, $gb GB free for $why (checked there when the run starts)"
    fi
  done
  say "  then:    each step's own guard at ${FLOOR} GB"
  case " $TO_RUN " in
    *" mac-js "*) [ -x node_modules/.bin/vitest ] || say "  needs:   npm ci first: node_modules/.bin/vitest is missing, and mac-js runs with it" ;;
  esac
  say "release-gate: a dry run (DIBS_GATE_DRY_RUN=1); nothing was run or deleted."
  exit 0
fi

rm -f "$OUT/GATE-PASSED"
if [ -n "$CARRIED" ]; then
  keep=" $(gate_keep | tr '\n' ' ') "
  for f in "$GATE"/*; do
    [ -e "$f" ] || continue
    case "$keep" in *" $(basename "$f") "*) ;; *) rm -rf "$f" ;; esac
  done
else
  rm -rf "$GATE"
  mkdir -p "$GATE"
  cp "$KEYFILE" "$GATE/progress"
fi
[ "${DIBS_GATE_FUZZ_ALL:-0}" = 1 ] || printf '%s\n' "${touched:-(none)}" >"$GATE/fuzz-targets.txt"
rm -f "$KEYFILE"
trap - EXIT

while read -r where gb why; do
  [ -n "$where" ] || continue
  if [ "$where" = mac ]; then
    bash scripts/target-budget.sh guard "$gb" ||
      die "this Mac needs $gb GB free for $why, checked once for the whole run. Free some (scripts/target-budget.sh report), then run the gate again: it resumes at ${TO_RUN%% *}."
  else
    say "release-gate: the builder needs $gb GB free for $why; asking it (gate/disk.log)"
    DIBS_MIN_FREE_GB="$FLOOR" scripts/ec2/builder.sh run --head "bash scripts/target-budget.sh guard $gb" >"$GATE/disk.log" 2>&1 ||
      { tail -n 5 "$GATE/disk.log" >&2; die "the builder has under $gb GB free for $why. Run the gate again once it has: it resumes at ${TO_RUN%% *}."; }
  fi
done < <(printf '%s\n' "$disk" | sed -n 's/^check=//p')
# The macOS-only script tests run under this checkout's vitest: a missing one is found now, not hours in.
case " $TO_RUN " in
  *" mac-js "*) [ -x node_modules/.bin/vitest ] ||
    die "node_modules/.bin/vitest is missing, and the last step runs the macOS-only script tests with it: run npm ci here first." ;;
esac
# For every step from here on: target-budget.sh's guard on this Mac, and gates.sh's on the builder
# (scripts/ec2/builder.sh and scripts/container/local-builder.sh pass it through).
export DIBS_MIN_FREE_GB="$FLOOR"

n=0
passed_steps=""
# step NAME COMMAND... run it, its output to gate/<n>-<name>.log; stop the gate if it fails. A
# step an earlier run at this commit passed is carried: its log is that run's.
step() {
  local name="$1"
  shift
  n=$((n + 1))
  local log="$GATE/$n-$name.log" t0=$SECONDS
  printf '\n==> %s. %s\n' "$n" "$name"
  if carried "$name"; then
    printf '    carried: passed in the earlier run at this commit (%s)\n' "$log"
    passed_steps="$passed_steps $name"
    return 0
  fi
  if "$@" >"$log" 2>&1; then
    printf '    ok (%ss)\n' "$((SECONDS - t0))"
    passed_steps="$passed_steps $name"
    echo "passed=$name" >>"$GATE/progress"
  else
    printf '    FAILED (%ss); the last lines of %s:\n' "$((SECONDS - t0))" "$log" >&2
    tail -n 30 "$log" | sed 's/^/    /' >&2
    die "step $n, $name, failed. No stamp was written. Run the gate again at this commit to resume at $name."
  fi
}

# ── the steps ──────────────────────────────────────────────────────────────────────────────────
# Each step is one function (or one command), the same in the serial gate and in the fan-out, so the
# two run the same commands and judge them by the same checks.

# 1. the EC2 gates: `scripts/ec2/builder.sh gates --head`.

# 2–3. the record, and the comparison with the baseline.
record() {
  scripts/ec2/builder.sh run --head "DIBS_RECORD_COMMIT=$SHA bash scripts/baseline-record.sh tmp-gate-run" &&
    rm -rf tmp-gate-run &&
    scripts/ec2/builder.sh pull tmp-gate-run >/dev/null &&
    mv tmp-gate-run "$GATE/run"
}
compare() {
  node scripts/baseline-compare.mjs compare "baselines/$BASE" "$GATE/run" --allow "$ALLOW" || return 1
  # Every suite the record ran must have exited 0 as well: a suite can fail in a way that names no
  # test (tier1.sh exits 1 when Playwright did; chaos.sh when a step did).
  node -e '
const meta = require(process.argv[1]);
const bad = Object.entries(meta.suites).filter(([, s]) => s.exit !== 0);
for (const [name, s] of bad) console.log(`suite ${name} exited ${s.exit}`);
process.exit(bad.length ? 1 : 0);' "$GATE/run/meta.json"
}

# 4. fuzz the touched targets (FUZZ_SECONDS is set with the plan, above).
# The targets: those touched since the baseline's commit, or, with DIBS_GATE_FUZZ_ALL=1, every one
# the record listed (so that list needs the record).
fuzz_targets() {
  if [ "${DIBS_GATE_FUZZ_ALL:-0}" = 1 ]; then
    node -e 'console.log(Object.keys(require(process.argv[1]).tests).join(" "))' "$GATE/run/fuzz.json"
  else
    node scripts/lib/fuzz-touched.mjs "$BASE_COMMIT" HEAD
  fi
}
fuzz() {
  if scripts/ec2/builder.sh run --head "bash scripts/fuzz-gate.sh $FUZZ_SECONDS $touched"; then return 0; fi
  # A finding leaves tmp-fuzz-gate/ in the builder's tree; a build that failed leaves nothing.
  rm -rf tmp-fuzz-gate
  if scripts/ec2/builder.sh pull tmp-fuzz-gate >/dev/null 2>&1 && [ -d tmp-fuzz-gate ]; then
    mv tmp-fuzz-gate "$GATE/fuzz-findings"
    echo "the inputs it found are in $GATE/fuzz-findings"
  fi
  return 1
}

# 4b. sync's deep convergence runs.
# The ordinary `cargo test` runs these properties at ~1/100 of the cases; 0.4.0 ships only when the
# convergence proof passes (the plan), so the release runs them whole. Bounded by count: each test
# fixes its case count and seed in tests/sync_convergence.rs. A positive control, as the Mac step
# has: all three must be reported run and passed, so a renamed test cannot pass by running nothing.
SYNC_DEEP=(
  the_history_does_not_depend_on_where_the_resume_points_fell_deep
  three_to_five_macs_converge_whatever_the_delivery_restarts_and_clocks_deep
  three_to_five_macs_that_prune_converge_on_the_same_history_and_keep_no_erased_text_deep
)
sync_deep() {
  scripts/ec2/builder.sh run --head \
    "cd src-tauri && cargo test --test sync_convergence -- --ignored --exact ${SYNC_DEEP[*]}" \
    >"$GATE/sync-deep.txt" 2>&1 || { cat "$GATE/sync-deep.txt"; return 1; }
  cat "$GATE/sync-deep.txt"
  local name
  for name in "${SYNC_DEEP[@]}"; do
    grep -q "^test $name \.\.\. ok\$" "$GATE/sync-deep.txt" || { echo "did not pass: $name" >&2; return 1; }
  done
  grep -q "test result: ok\. ${#SYNC_DEEP[@]} passed; 0 failed" "$GATE/sync-deep.txt" ||
    { echo "expected ${#SYNC_DEEP[@]} deep runs to pass, and only them" >&2; return 1; }
}

# 5. the Mac: clippy, and the tests only macOS has.
# The shared build state's folder, as scripts/target-budget.sh finds it: DIBS_SCRATCH, from the
# environment or the maintainer's private env file (scripts/maintainer-paths.sh), else
# ${XDG_CACHE_HOME:-~/.cache}/dibs.
# shellcheck source=/dev/null
. "$ROOT/scripts/maintainer-paths.sh"
SCRATCH="${DIBS_SCRATCH:-${XDG_CACHE_HOME:-$HOME/.cache}/dibs}"
MAC_TARGET="${DIBS_MAC_TARGET_DIR:-$SCRATCH/mac-build/target}"
SLOT="${DIBS_BUILD_SLOT:-$SCRATCH/streams/build-slot}"
# `mac cargo ARGS` is scripts/target-budget.sh's `cargo`: the disk guard, the shared target's lock for
# the whole command, the build slot, background priority unless DIBS_OWNER_WAITING=1, no incremental
# state, and a sweep of what no recent build used (../dibs-spec/app-docs/superpowers/AGENTS.md, "Build directories").
mac() {
  shift
  DIBS_MAC_TARGET_DIR="$MAC_TARGET" DIBS_BUILD_SLOT="$SLOT" bash scripts/target-budget.sh cargo "$@"
}
# From src-tauri, with CARGO_MANIFEST_DIR, as `cargo test` runs it.
lib_tests() { (cd src-tauri && CARGO_MANIFEST_DIR="$PWD" "$MAC_BIN" "$@"); }
# The macOS library tests, in two halves: the build and the list, which need nothing from Linux, and
# the run, which subtracts the Linux record's list. The serial gate runs one after the other; the
# fan-out builds while the record runs.
mac_tests_build() {
  # One build, then the test binary itself for the list and for the run. `cargo test` twice used to
  # compile twice, because build.rs moved the build number on every cargo command (212 s at
  # background priority, measured, for a run whose tests take 3 s). It now re-runs only when an
  # input changed, so a second `cargo test` would be fresh; one build is still the simpler shape.
  mac cargo test --manifest-path src-tauri/Cargo.toml --lib --no-run --message-format=json >"$GATE/mac-build.json" || return 1
  MAC_BIN="$(node -e '
const lines = require("fs").readFileSync(process.argv[1], "utf8").split("\n").filter((l) => l.startsWith("{"));
const hits = lines.map((l) => JSON.parse(l))
  .filter((m) => m.reason === "compiler-artifact" && m.profile?.test && m.target?.name === "dibs_lib" && m.executable);
if (hits.length !== 1) { console.error(`expected one library test binary, found ${hits.length}`); process.exit(1); }
console.log(hits[0].executable);' "$GATE/mac-build.json")" || return 1
  # Run a link of it the gate owns. The target's lock ends with the build, and the shared target is
  # every worktree's: another one's build could replace the binary at that path before it runs here.
  ln -f "$MAC_BIN" "$GATE/mac-lib-tests" 2>/dev/null || cp "$MAC_BIN" "$GATE/mac-lib-tests" || return 1
  MAC_BIN="$GATE/mac-lib-tests"
  lib_tests --list >"$GATE/mac-list.txt" || return 1
}
mac_tests_run() {
  MAC_BIN="$GATE/mac-lib-tests"
  node scripts/lib/mac-only-tests.mjs "$GATE/mac-list.txt" "$GATE/run/rust.json" >"$GATE/mac-only.txt" || return 1
  local count min="${DIBS_GATE_MAC_MIN:-40}"
  count="$(grep -c . "$GATE/mac-only.txt" || true)"
  echo "$count library tests are macOS-only (gate/mac-only.txt)"
  # A positive control, as the CI macOS lane has: a list that came out short means the subtraction
  # went wrong, and running it would pass by testing nothing.
  [ "$count" -ge "$min" ] || { echo "fewer than $min: the Mac's share of the suite is missing" >&2; return 1; }
  # shellcheck disable=SC2046 # one name per line, none with spaces
  # The header is cargo's: the parser below reads a binary's results under its "Running" line.
  {
    echo "     Running unittests src/lib.rs ($MAC_BIN)"
    lib_tests --exact --test-threads=1 $(cat "$GATE/mac-only.txt")
  } >"$GATE/mac-tests-output.txt" 2>&1
  local status=$?
  cat "$GATE/mac-tests-output.txt"
  [ "$status" -eq 0 ] || return 1
  # Every name ran: passed, or ignored by its own #[ignore]. None failed, none went missing.
  node --input-type=module -e '
import { readFileSync } from "node:fs";
import { parseCargoTest } from "./scripts/baseline-compare.mjs";
const want = readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean);
const { tests, problems } = parseCargoTest(readFileSync(process.argv[2], "utf8"));
const got = new Map(Object.entries(tests).map(([id, s]) => [id.replace(/^src\/lib\.rs \| /, ""), s]));
const missing = want.filter((name) => !got.has(name));
const failed = want.filter((name) => got.get(name) === "failed");
for (const p of problems) console.log(`parse: ${p}`);
for (const m of missing) console.log(`did not run: ${m}`);
for (const f of failed) console.log(`FAILED: ${f}`);
const counts = {}; for (const name of want) counts[got.get(name)] = (counts[got.get(name)] ?? 0) + 1;
console.log(`macOS-only tests: ${JSON.stringify(counts)}`);
process.exit(problems.length || missing.length || failed.length ? 1 : 0);' "$GATE/mac-only.txt" "$GATE/mac-tests-output.txt"
}
mac_tests() { mac_tests_build && mac_tests_run; }

# 6. the script tests only macOS can run: every file scripts/lib/mac-js-tests.mjs lists, here, with
# the check it makes against the Linux record (the 0.5.1 final review's F6: install.sh shipped about
# 246 changed lines without its own suite having run once).
mac_js() {
  local files status
  files="$(node scripts/lib/mac-js-tests.mjs files)" || return 1
  rm -f "$GATE/mac-js.json"
  # shellcheck disable=SC2086 # one path per line, none with spaces
  node_modules/.bin/vitest run --maxWorkers=2 --reporter=default --reporter=json --outputFile.json="$GATE/mac-js.json" $files
  status=$?
  [ -s "$GATE/mac-js.json" ] || { echo "vitest wrote no report (exit $status)" >&2; return 1; }
  node scripts/lib/mac-js-tests.mjs check "$GATE/mac-js.json" "$GATE/run/vitest.json" "$MAC_JS_MIN" || return 1
  [ "$status" -eq 0 ] || { echo "vitest exited $status" >&2; return 1; }
}

# ── the fan-out (DIBS_GATE_FANOUT=1) ─────────────────────────────────────────────────────────
# Every step starts at once (each EC2 step on a pool builder of its own, the Mac's on this Mac), as
# far as what it reads allows, and the verdict is taken in the serial order: see the header.
FAN="$GATE/fan"
FAN_ORDER="ec2-gates record compare fuzz sync-deep mac-clippy mac-tests mac-js"
FAN_PIDS=""
FAN_MEMBERS=""
DEEP_SPLIT="${DIBS_GATE_DEEP_SPLIT:-3}"

# fan_job STEP MEMBER COMMAND... COMMAND in the background, on pool builder MEMBER ("" for this
# Mac); its output in fan/STEP.log, its seconds in fan/STEP.s, and its exit status in fan/STEP.rc,
# written last, so that the file says the step has ended. A builder is terminated as soon as its own
# step has ended (DIBS_GATE_KEEP_POOL=1 leaves it to its idle watchdog), and what it cost is noted
# first (fan/cost.txt).
fan_job() {
  local step="$1" member="$2"
  shift 2
  [ -z "$member" ] || FAN_MEMBERS="$FAN_MEMBERS $member"
  (
    # A pool builder runs this one step, so its own guard, when the step starts, is its whole run's
    # check: the floor is for the disks the run's other steps share.
    if [ -n "$member" ]; then export DIBS_BUILDER="pool:$member"; unset DIBS_MIN_FREE_GB; else unset DIBS_BUILDER; fi
    t0=$SECONDS
    echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) start" >"$FAN/$step.log"
    if "$@" >>"$FAN/$step.log" 2>&1; then rc=0; else rc=$?; fi
    echo "$((SECONDS - t0))" >"$FAN/$step.s"
    if [ -n "$member" ]; then
      bash scripts/ec2/pool.sh cost "$member" >>"$FAN/cost.txt" 2>/dev/null || true
      [ "${DIBS_GATE_KEEP_POOL:-0}" = 1 ] || bash scripts/ec2/pool.sh down "$member" >/dev/null 2>&1 || true
    fi
    echo "$rc" >"$FAN/$step.rc.tmp" && mv "$FAN/$step.rc.tmp" "$FAN/$step.rc"
  ) &
  FAN_PIDS="$FAN_PIDS $!"
}
fan_wait() { while [ ! -f "$FAN/$1.rc" ]; do sleep 3; done; }
# fan_after STEP COMMAND... COMMAND once STEP has ended, and only if it passed.
fan_after() {
  local s="$1"
  shift
  fan_wait "$s"
  [ "$(cat "$FAN/$s.rc")" = 0 ] || { echo "not run: $s failed"; return 1; }
  "$@"
}
# One deep run on a builder of its own, held to the same positive control as all three together:
# its name reported passed, and only it run.
sync_deep_one() {
  local name="$1" out="$FAN/sync-deep-$1.txt"
  scripts/ec2/builder.sh run --head \
    "cd src-tauri && cargo test --test sync_convergence -- --ignored --exact $name" >"$out" 2>&1 || { cat "$out"; return 1; }
  cat "$out"
  grep -q "^test $name \.\.\. ok\$" "$out" || { echo "did not pass: $name" >&2; return 1; }
  grep -q "test result: ok\. 1 passed; 0 failed" "$out" || { echo "expected $name to pass, and only it" >&2; return 1; }
}
fan_fuzz_all() {
  touched="$(fuzz_targets)" || return 1
  printf '%s\n' "${touched:-(none)}" >"$GATE/fuzz-targets.txt"
  if [ -z "$touched" ]; then : >"$FAN/fuzz.absent"; echo "no target to fuzz"; return 0; fi
  fuzz
}
fan_mac_tests() {
  # After the Mac's clippy, as in the serial gate: both build in the one shared target, under its lock.
  fan_wait mac-clippy
  mac_tests_build || return 1
  fan_after record mac_tests_run
}
# After the Mac's library tests, so the two do not load this Mac at once (0.5.1's flakes were load).
fan_mac_js() {
  fan_wait mac-tests
  fan_after record mac_js
}
# A step's state: pending, pass, fail, or absent (a fuzz pass with nothing to fuzz).
fan_state() {
  local i rc pending=0
  if [ "$1" = sync-deep ] && [ "$DEEP_SPLIT" = 3 ]; then
    for i in 1 2 3; do
      if [ -f "$FAN/sync-deep-$i.rc" ]; then
        [ "$(cat "$FAN/sync-deep-$i.rc")" = 0 ] || { echo fail; return; }
      else
        pending=1
      fi
    done
    if [ $pending = 1 ]; then echo pending; else echo pass; fi
    return
  fi
  if [ "$1" = fuzz ] && [ "${DIBS_GATE_FUZZ_ALL:-0}" != 1 ] && [ -z "$touched" ]; then echo absent; return; fi
  [ -f "$FAN/$1.rc" ] || { echo pending; return; }
  if [ "$1" = fuzz ] && [ -f "$FAN/fuzz.absent" ]; then echo absent; return; fi
  rc="$(cat "$FAN/$1.rc")"
  if [ "$rc" = 0 ]; then echo pass; else echo fail; fi
}
fan_seconds() {
  local i s max=0
  if [ "$1" = sync-deep ] && [ "$DEEP_SPLIT" = 3 ]; then
    for i in 1 2 3; do
      s="$(cat "$FAN/sync-deep-$i.s" 2>/dev/null || echo 0)"
      if [ "$s" -gt $max ]; then max=$s; fi
    done
    echo $max
  else
    cat "$FAN/$1.s" 2>/dev/null || echo "?"
  fi
}
# A step's output, as the serial gate's gate/<n>-<step>.log holds it.
fan_log() {
  local i
  if [ "$1" = sync-deep ] && [ "$DEEP_SPLIT" = 3 ]; then
    : >"$GATE/sync-deep.txt"
    for i in 1 2 3; do
      cat "$FAN/sync-deep-$i.log" 2>/dev/null || true
      if [ -f "$FAN/sync-deep-${SYNC_DEEP[$((i - 1))]}.txt" ]; then
        cat "$FAN/sync-deep-${SYNC_DEEP[$((i - 1))]}.txt" >>"$GATE/sync-deep.txt"
      fi
    done
  else
    cat "$FAN/$1.log" 2>/dev/null || true
  fi
}
fan_kill_tree() {
  local c
  for c in $(pgrep -P "$1" 2>/dev/null); do fan_kill_tree "$c"; done
  kill "$1" 2>/dev/null || true
}
# Stop whatever still runs, and terminate the builders still up (whatever DIBS_GATE_KEEP_POOL says
# when the gate is cut short: a step stopped half-way leaves nothing worth keeping).
fan_stop() {
  local p
  for p in $FAN_PIDS; do fan_kill_tree "$p"; done
  # shellcheck disable=SC2086
  [ -z "$FAN_MEMBERS" ] || bash scripts/ec2/pool.sh down $FAN_MEMBERS >/dev/null 2>&1 || true
}

fanout() {
  mkdir -p "$FAN"
  case "$DEEP_SPLIT" in 1 | 3) ;; *) die "DIBS_GATE_DEEP_SPLIT is 1 (the deep runs together, on one builder) or 3 (each on its own)." ;; esac
  local tree prefix t0=$SECONDS s st verdict all printed=" " i
  tree="$(basename "$ROOT" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9\n' '-' | cut -c1-28 | sed 's/-*$//')"
  prefix="g-$tree"
  trap 'fan_stop' EXIT
  trap 'fan_stop; exit 130' INT TERM
  say ""
  say "==> fan-out: the EC2 steps on pool builders $prefix-*, the Mac's here, all at once (gate/fan/)"
  # A step an earlier run at this commit passed is carried: marked passed at once and never started,
  # so the steps that wait on it (fan_after, fan_wait) go ahead with what it left in gate/.
  fan_carry() { echo 0 >"$FAN/$1.s" && echo 0 >"$FAN/$1.rc"; }
  launch() {
    local s="$1"
    shift
    if carried "$s"; then fan_carry "$s"; else fan_job "$s" "$@"; fi
  }
  launch ec2-gates "$prefix-gates" scripts/ec2/builder.sh gates --head
  launch record "$prefix-record" record
  launch compare "" fan_after record compare
  if [ "${DIBS_GATE_FUZZ_ALL:-0}" = 1 ]; then
    launch fuzz "$prefix-fuzz" fan_after record fan_fuzz_all
  elif [ -n "$touched" ]; then
    launch fuzz "$prefix-fuzz" fuzz
  else
    say "==> fuzz: no target is touched since $BASE ($BASE_COMMIT); nothing to fuzz"
  fi
  if [ "$DEEP_SPLIT" = 3 ]; then
    for i in 1 2 3; do
      if carried sync-deep; then fan_carry "sync-deep-$i"; else fan_job "sync-deep-$i" "$prefix-deep$i" sync_deep_one "${SYNC_DEEP[$((i - 1))]}"; fi
    done
  else
    launch sync-deep "$prefix-deep" sync_deep
  fi
  launch mac-clippy "" mac cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
  launch mac-tests "" fan_mac_tests
  launch mac-js "" fan_mac_js

  while :; do
    for s in $FAN_ORDER; do
      st="$(fan_state "$s")"
      case "$st" in pass | fail) ;; *) continue ;; esac
      case "$printed" in *" $s "*) continue ;; esac
      printed="$printed$s "
      if carried "$s"; then say "    $s: carried from the earlier run at this commit"; continue; fi
      say "    $s: $([ "$st" = pass ] && echo ok || echo FAILED) ($(fan_seconds "$s")s; $((SECONDS - t0))s into the gate)"
      # As soon as it passes, so a gate cut short still resumes after it. Only the steps before the
      # first that did not pass are carried (scripts/lib/gate-plan.mjs), as the serial gate's would be.
      [ "$st" != pass ] || echo "passed=$s" >>"$GATE/progress"
    done
    # The verdict, in the serial order: the first step that failed once every step before it passed.
    verdict=""
    all=1
    for s in $FAN_ORDER; do
      st="$(fan_state "$s")"
      case "$st" in
        pass | absent) ;;
        pending) all=0; break ;;
        fail) verdict="$s"; break ;;
      esac
    done
    [ -z "$verdict" ] && [ $all = 0 ] || break
    sleep 5
  done

  # The serial gate's numbering and logs, for the steps it would have run.
  n=0
  passed_steps=""
  {
    echo "fan-out at $SHA: wall $((SECONDS - t0))s, deep runs split $DEEP_SPLIT way(s)"
    for s in $FAN_ORDER; do echo "$s $(fan_state "$s") $(fan_seconds "$s")s"; done
  } >"$GATE/fanout.txt"
  for s in $FAN_ORDER; do
    st="$(fan_state "$s")"
    [ "$st" != absent ] || continue
    n=$((n + 1))
    printf '\n==> %s. %s\n' "$n" "$s"
    if carried "$s"; then
      printf '    carried: passed in the earlier run at this commit (%s)\n' "$GATE/$n-$s.log"
      passed_steps="$passed_steps $s"
      continue
    fi
    fan_log "$s" >"$GATE/$n-$s.log"
    if [ "$s" = "$verdict" ]; then
      fan_stop
      printf '    FAILED (%ss); the last lines of %s:\n' "$(fan_seconds "$s")" "$GATE/$n-$s.log" >&2
      tail -n 30 "$GATE/$n-$s.log" | sed 's/^/    /' >&2
      die "step $n, $s, failed. No stamp was written. Run the gate again at this commit to resume at $s."
    fi
    printf '    ok (%ss)\n' "$(fan_seconds "$s")"
    passed_steps="$passed_steps $s"
  done
  wait
  # A passing gate's builders have each gone with their step, or are kept on purpose: nothing to stop.
  trap - EXIT INT TERM
  [ -f "$FAN/cost.txt" ] && cat "$FAN/cost.txt" >>"$GATE/fanout.txt"
  touched="$(cat "$GATE/fuzz-targets.txt")"
  [ "$touched" != "(none)" ] || touched=""
  say ""
  say "==> fan-out: every step passed, in $((SECONDS - t0))s"
}

if [ "${DIBS_GATE_FANOUT:-0}" = 1 ]; then
  fanout
else
  # ── the serial gate (the default) ──
  step ec2-gates scripts/ec2/builder.sh gates --head
  step record record
  step compare compare
  # With DIBS_GATE_FUZZ_ALL=1 the targets are the record's, so they are known only now.
  if [ "${DIBS_GATE_FUZZ_ALL:-0}" = 1 ]; then
    touched="$(fuzz_targets)"
    printf '%s\n' "${touched:-(none)}" >"$GATE/fuzz-targets.txt"
  fi
  if [ -n "$touched" ]; then
    step fuzz fuzz
  else
    say ""
    say "==> fuzz: no target is touched since $BASE ($BASE_COMMIT); nothing to fuzz"
  fi
  step sync-deep sync_deep
  step mac-clippy mac cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
  step mac-tests mac_tests
  step mac-js mac_js
fi

# ── the stamp ──────────────────────────────────────────────────────────────────────────────────
[ "$(git rev-parse HEAD)" = "$SHA" ] || die "HEAD moved while the gate ran ($SHA → $(git rev-parse HEAD)); no stamp."
[ -z "$(git status --porcelain)" ] || die "the tree changed while the gate ran; no stamp."
{
  echo "commit=$SHA"
  echo "tree=$(git rev-parse "HEAD^{tree}")"
  echo "version=$VERSION"
  echo "baseline=$BASE"
  echo "fuzzed=${touched:-none}"
  echo "fuzz_seconds=$FUZZ_SECONDS"
  echo "mac_min=${DIBS_GATE_MAC_MIN:-40}"
  echo "mac_js_min=$MAC_JS_MIN"
  echo "linux_builder=${DIBS_BUILDER:-shared}"
  echo "steps=$(echo "$passed_steps" | sed 's/^ //')"
  echo "resumed=${CARRIED:-none}"
  echo "passed_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
} >"$OUT/GATE-PASSED"
say ""
say "release-gate: PASSED. $OUT/GATE-PASSED:"
sed 's/^/  /' "$OUT/GATE-PASSED"
