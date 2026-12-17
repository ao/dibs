#!/usr/bin/env bash
# One entry point for building, running and checking Dibs.
#
# Why this exists: there are three ways to run this app and choosing the wrong one costs an
# afternoon rather than a minute. `tauri dev` cannot test paste-back at all, for a reason that is
# invisible from the symptom — so the failure mode is concluding your paste code is broken when it
# is not. And the browser tier's reporter prints `0 FAILED` while exiting 1 on a collection error,
# so a wrapper that reports its exit code would lie. Both are handled below.
#
# This script adds six things over typing the npm scripts directly: the mode list in one place, a
# probe for the app that holds our hotkey, the paste-back warning on the mode that cannot do it,
# the gates in the right order with the flags this machine requires, a STOP of whatever instance is
# already running — after the build, never before it, because a clipboard manager that is not
# running is losing the user's copies — and an identity line for the build that just started. It
# delegates everything else — in particular it does NOT reimplement `scripts/dev-bundle.sh`'s
# signing-identity flow, which already explains itself better than a wrapper could.
#
# `/usr/bin/env bash` finds bash 3.2.57 on this machine, not a Homebrew 5.x. So: no associative
# arrays, no `local -n`, no `${x^^}`. Process substitution and `$(( ))` are fine in 3.2.
set -euo pipefail

cd "$(dirname "$0")"

usage() {
  cat <<'EOF'
Usage: ./run.sh <mode>

  web       UI only. 999 fixture clips, no Rust, no permissions, hot reload.
            The fastest loop and where most frontend work belongs.
            Add ?mode=ask for the hub in Ask, ?surface=ask for Ask standalone.

  dev       The real app, fast rebuilds. PASTE-BACK DOES NOT WORK HERE — use `signed`.
            Stops a running instance first, so it is not capturing while this compiles —
            seconds, not minutes, and unavoidable here because `tauri dev` builds and
            launches as one thing. `signed` builds first instead. Cargo build is
            INCREMENTAL here on purpose: this is the fast loop.

  signed    Incrementally build, sign and launch the real .app with a stable code
            signature, so the Accessibility grant survives. This is the fast native
            loop for paste-back and selected-text capture. It builds once while the
            old copy keeps capturing, then stops, signs and launches it. TypeScript
            checking stays in `check` and `gates`, outside this edit-run loop.

  signed-clean
            Delete Dibs's own compiled artifacts before doing the same signed build.
            Dependencies stay cached. Use this only to diagnose stale artifacts or to
            prove a clean app build; routine Rust changes do not need it.

  test [FILTER]
            Run the Rust tests through the canonical macOS temp path, incrementally.
            Pass a module or test-name filter while iterating; omit it for the full suite.
            A bare filter runs the LIBRARY tests only (`--lib`), so it never reaches
            src-tauri/tests/*.rs and "0 passed" there means no match, not green. For an
            integration file, start with a flag: ./run.sh test --test privacy

  gates     AGENTS.md §4's five gates plus the browser tier, in order, with the flags
            this machine requires. SIX things run; five of them are "the gates".
  check     The three `npm run check` covers (tsc, vitest, cargo test) — faster.

  bundle    Where the built .app is, what it is, and whether it is running. Every fact
            comes out of the bundle itself, including whether it carries a build identity
            at all — it will say so plainly when it does not, rather than printing a
            number from somewhere else.

Environment:

  DIBS_SIGN_IDENTITY     Passed through to scripts/dev-bundle.sh.

Nothing here installs anything. If node_modules is missing it says so and stops,
because installing as a side effect of "run the app" is not what you asked for.
EOF
}

# ──────────────────────────────────────────────────────────────────────────────
# Where this tree's binaries actually live
#
# src-tauri/target is a SYMLINK into the main checkout when you are in a worktree, and macOS reports
# the symlink-RESOLVED path in a process's `comm`. Measured: a copy launched from this worktree
# shows as /Users/me/src/dibs/src-tauri/target/... while this script's own $PWD is the
# worktree. So resolve before comparing paths, or every match below silently finds nothing — and
# "nothing is running" is indistinguishable from "the comparison is broken", which is the worst
# possible failure for a function whose whole job is to stop a process.
#
# A reader who sees the main-checkout path in the output and concludes the wrong tree was built is
# wrong twice: that path IS this tree's build output, via the symlink.
#
# Two executables, not one, and this is the bug the previous version of this file had:
#   `tauri dev`  runs target/debug/dibs                                    <- no bundle in the path
#   `signed`     runs "target/debug/bundle/macos/Dibs.app/Contents/MacOS/Dibs"
# A matcher written for only the second one cannot see a `tauri dev` instance at all. The bundle is
# tauri.conf.json's productName, "Dibs", and the executable in it its mainBinaryName, also "Dibs":
# `tauri build` renames cargo's `dibs` to it, while `tauri dev` runs cargo's binary as it is. Every path stays quoted because the checkout path may
# contain spaces, and `ps` lines are split with `read -r pid exe`, which leaves the whole rest of
# the line, spaces and all, in `exe`.
TARGET_DIR=""
DEV_EXE=""
APP_BUNDLE_ABS=""
BUNDLE_EXE=""
DIBS_IDENTIFIER="com.ataiva.dibs"

resolve_paths() {
  [ -n "$TARGET_DIR" ] && return 0
  TARGET_DIR="$(cd -P src-tauri/target 2>/dev/null && pwd -P)" || TARGET_DIR=""
  [ -z "$TARGET_DIR" ] && return 0
  DEV_EXE="$TARGET_DIR/debug/dibs"
  APP_BUNDLE_ABS="$TARGET_DIR/debug/bundle/macos/Dibs.app"
  BUNDLE_EXE="$APP_BUNDLE_ABS/Contents/MacOS/Dibs"
  return 0
}

# The relative path stays relative on purpose: it is what you type, and `./run.sh bundle` printing
# an absolute path into another directory is exactly the confusion the comment above describes.
bundle_path() { echo "src-tauri/target/debug/bundle/macos/Dibs.app"; }

# Pids of the two executables above, exact-matched.
#
# Why not `pgrep -f`: its pattern is an extended regex, so every `.` in the path is a wildcard and
# the path has to be escaped by hand; and `pgrep -f target/debug/dibs` ALSO matches the bundle
# path, because the bundle lives under target/debug too. An equality test on `ps -o comm=` needs no
# escaping and cannot over-match. `comm` is the full executable path on macOS, not a truncated name
# — checked against a live instance.
instance_pids() {
  resolve_paths
  [ -z "$TARGET_DIR" ] && return 0
  local pid exe
  while read -r pid exe; do
    case "$exe" in
      "$DEV_EXE"|"$BUNDLE_EXE") printf '%s\n' "$pid" ;;
    esac
  done < <(ps -A -o pid=,comm=)
  return 0
}

# A copy of the app that is NOT this tree's build — /Applications, another worktree, a copy on the
# Desktop. A copy under the bundle name before 0.5.0 is not looked for: that was an installed 0.4.x,
# and the upgrade path from it is gone (the 0.5.1 design, decision 2).
# Reported, never killed. It may be holding the chord, which the user needs to know; but a wrapper
# that kills binaries it did not build is a wrapper nobody runs twice.
#
# That promise was over-stated until the quit was made pid-scoped: the stop used to send an Apple
# Event addressed to the BUNDLE IDENTIFIER, which this machine resolves to one of six registered
# bundle paths, so it could quit a process this function had just promised not to touch. See
# ask_to_quit.
foreign_pids() {
  resolve_paths
  local pid exe
  while read -r pid exe; do
    case "$exe" in
      "$DEV_EXE"|"$BUNDLE_EXE") ;;
      */"Dibs.app"/Contents/MacOS/Dibs) printf '%s\n' "$pid" ;;
    esac
  done < <(ps -A -o pid=,comm=)
  return 0
}

# ──────────────────────────────────────────────────────────────────────────────
# Which chord will Dibs actually try to bind, and does anything already hold it?
#
# The first version of this warned whenever Maccy was running, because Maccy owns ⌘⇧C and ⌘⇧C is the
# schema default. That is wrong on any machine where the user has rebound it, and this machine is one:
# `hotkey.surface.clipboard` is `CmdOrCtrl+Shift+M` here, so the clash the warning described did not
# exist and the advice it gave — press ⌥Space instead — pointed away from a chord that works.
#
# A warning that fires for the wrong reason is worse than no warning: it gets dismissed, and then the
# real one is dismissed with it. So read the SETTING, not the default. Same source the spec suite's
# machine-state registry reads (`60-runbook/machine-state.tsv`, `configured-clipboard-chord`), whose
# own note makes the point: the override is why `maccy-holds-chord` can be yes without blocking a build.
#
# stderr is NOT suppressed on the read. This is a probe whose answer can be an absence, and hiding the
# reason turns "your settings file is unreadable" into "you are on the default", which is the one
# answer that makes this function say nothing.
CHORD_SETTING="hotkey.surface.clipboard"
SETTINGS="$HOME/Library/Application Support/$DIBS_IDENTIFIER/settings.json"

configured_chord() {
  if [ ! -f "$SETTINGS" ]; then echo "default"; return 0; fi
  python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception as e:
    print("unreadable: %s" % e, file=sys.stderr); print("unknown"); raise SystemExit(0)
print(d.get("hotkey.surface.clipboard") or "default")
' "$SETTINGS"
}

warn_if_chord_is_taken() {
  local chord holder=""
  chord="$(configured_chord)"

  # Maccy is the known holder of ⌘⇧C on this machine. Add a row here, do not widen the match: a
  # competitor that holds a DIFFERENT chord is not a reason to warn about this one.
  if pgrep -x Maccy >/dev/null; then holder="Maccy"; fi

  if [ "$chord" = "unknown" ]; then
    echo "  ⚠  could not read $SETTINGS — the reason is above. Chord state unknown." >&2
    return 0
  fi

  # Only ⌘⇧C collides with Maccy. Match any spelling of it; anything else is information, not a clash.
  case "$chord" in
    default|*Shift+C|*shift+c|*Shift+c)
      if [ -n "$holder" ]; then
        cat >&2 <<EOF

  ⚠  $holder is running, and it owns ⌘⇧C — which is the chord this build will ask for
     ($CHORD_SETTING is $([ "$chord" = default ] && echo "unset, so the schema default ⌘⇧C" || echo "$chord")).

     Hotkey registration is first-come-first-served, so the request will be REFUSED. This does
     not stop the launch and it is not hidden in a log — a banner names the chord, the platform's
     own message, and the setting to change.

     Three ways past it, in order of least effort:
       • press ⌥Space instead — it opens the same hub, in Ask
       • rebind $CHORD_SETTING under Settings → Hotkeys
       • quit $holder

EOF
      fi
      ;;
    *)
      echo "  ·  hub chord: $chord  (rebound off the ⌘⇧C default, so a running Maccy does not clash)" >&2
      [ -n "$holder" ] && echo "     $holder is running and holds ⌘⇧C, which this build does not ask for." >&2
      echo >&2
      ;;
  esac
}

# ──────────────────────────────────────────────────────────────────────────────
# Stopping the instance that is already running
#
# An instance already running is the trap a rebuild walks into, and it is silent.
#
# `open` on a bundle that has been REPLACED on disk does not reactivate the old process — macOS
# launches a second one. So after `./run.sh signed` you can have two copies of Dibs, and the OLD one still
# holds the global chord, because hotkey registration is first-come-first-served and it asked first.
# Press the chord and you get the build you were trying to replace, with the bug you just fixed still
# in it. Measured 2026-10-06: a 9h43m-old instance and a 1m-old one, same bundle path, the new one's
# request refused by its own predecessor.
#
# ── Since 2026-10-13 the app itself refuses to run twice (src-tauri/src/instance.rs): the second
#    process hands its launch to the first and exits, and the first RELAUNCHES INTO a different
#    signed bundle rather than keeping the chord. So "two copies" above no longer happens. The stop
#    still earns its place: under `dev` the new build is a bare binary that cannot be handed to, so it
#    would exit and leave the old one running; and stopping first means the build is never racing a
#    quit.
#
# ── The user originally asked for every launch to do a full build and kill the old copy. On
#    2026-11-24 they explicitly replaced the full-build half: iteration speed is now the priority,
#    so `signed` is incremental and `signed-clean` names the exceptional clean build. The stop
#    remains because it fixed a different failure: without it the old process kept the chord and
#    made a successful rebuild look unchanged. Quitting an app someone may be mid-way through is
#    normally their call; here the script first builds while the old copy keeps capturing, then
#    stops only the exact executable from this tree.
#
# ── Graceful, and "graceful" is worth being precise about, because the three ways to stop this app
#    are not equivalent:
#      1. a quit REQUEST is the only one the APP sees — an Apple Event, which is what
#         `NSRunningApplication.terminate()` sends on this machine's behalf (see ask_to_quit for why
#         it is spelled that way and not `tell application id`). AppKit turns it into the app's own
#         terminate path rather than going around it, so Rust destructors and Tauri's exit hooks run.
#      2. SIGTERM is not handled anywhere in src-tauri/src — grep for signal/SIGTERM finds only
#         unrelated words — so the default disposition applies and the process dies without running
#         a single destructor.
#      3. SIGKILL is (2) and uncatchable.
#    So (1), then (2), and NEVER (3) from a script. SQLite survives all three — that is what the
#    journal is for, and src-tauri/src/store/recovery.rs with its DatabaseRecoveryBanner exist for
#    the case where it does not — but "recoverable" is not "free", and making the user read a
#    recovery banner is a worse outcome than waiting six seconds. There is a second reason (1) comes
#    first: `clipboard.clearHistoryOnQuit` is in settings/schema.rs and is not yet read by any code;
#    the day it is, (2) and (3) will silently skip it.
#
# ── `timeout` is not installed on this box and neither is `gtimeout` — `which timeout gtimeout`
#    finds nothing — so every deadline here is a poll loop.

# wait_for_exit <seconds> <pid>...  — 0 if all gone, 1 if any still alive at the deadline.
wait_for_exit() {
  local deadline="$1"; shift
  local ticks=$((deadline * 5)) waited=0 alive pid state
  while [ "$waited" -lt "$ticks" ]; do
    alive=0
    for pid in "$@"; do
      # A zombie counts as DEAD: it holds no SQLite handle and no hotkey. This is `ps -o state=`
      # rather than `kill -0` because `kill -0` SUCCEEDS on a zombie, so a loop built on it would
      # wait out the whole deadline on a process that is already finished. Honest note: the control
      # that tried to produce a zombie did not manage to — bash reaped the child before the loop
      # looked, and `ps -o state=` came back empty, which this arm also treats as dead. So the `Z*`
      # arm is defensive and UNEXERCISED; the empty arm is the one that was watched.
      state="$(ps -o state= -p "$pid" 2>/dev/null | tr -d ' ')" || state=""
      case "$state" in
        ""|Z*) ;;
        *) alive=1 ;;
      esac
    done
    if [ "$alive" -eq 0 ]; then return 0; fi
    sleep 0.2
    waited=$((waited + 1))
  done
  return 1
}

# ask_to_quit <pid>... — ask exactly these processes to quit, gracefully, and wait.
#
# ── Addressed BY PID, and that is the whole point of this shape.
#
#    The obvious spelling is `osascript -e 'tell application id "$DIBS_IDENTIFIER" to quit'`. It was
#    used here and it is WRONG, because an Apple Event addressed to a bundle identifier carries no
#    pid: Launch Services resolves the id to whatever it feels like, while the loop below measures
#    the pids this script actually chose. Those are two different sets. Measured on this machine:
#    `lsregister -dump` has TWO `bundle id:` records for it and SIX registered bundle
#    paths (this tree's, plus five stale /Volumes/dmg.* copies), so more than one candidate exists
#    for that id. The id-addressed event could therefore quit a copy that foreign_pids() had just
#    promised, in writing, not to touch — and then say nothing about it.
#
#    `NSRunningApplication.terminate()` is the same graceful request — AppKit turns it into the
#    app's own terminate path, so destructors and Tauri's exit hooks run — but addressed to ONE
#    process identifier. Verified read-only, without terminating anything:
#      runningApplicationWithProcessIdentifier(45320)
#        -> bundleIdentifier=$DIBS_IDENTIFIER  pid=45320  terminated=false
#      runningApplicationWithProcessIdentifier(999999) -> nil
#    So the lookup is real, it is pid-scoped, and an unresolvable pid is a clean nil rather than an
#    error. $DIBS_IDENTIFIER is no longer used to ADDRESS anything; it stays as the identifier the
#    user sees in `codesign` and `tccutil` output.
#
#    Expected side benefit, UNPROVEN: a `tauri dev` process runs the bare binary and so could never
#    answer a bundle-addressed event — it always paid the full six seconds and then took a SIGTERM.
#    It is an NSApplication like any other, so it should now answer this. Not verified: that would
#    mean launching `dev`, which this round does not do.
#
# ── `terminate()` returns immediately rather than blocking on a reply, so there is no backgrounded
#    osascript to clean up and no way for a wedged app to hang this script. The deadline is still
#    ours, and it is still a poll loop, because `timeout` is not installed on this box.
#
# ── stderr is suppressed here and ONLY here: this is not a probe whose answer is an absence — the
#    answer is whether the pids went away, which is measured directly below, so osascript's own
#    complaint adds noise and not information.
ask_to_quit() {
  local pid
  for pid in "$@"; do
    osascript -l JavaScript -e "ObjC.import('AppKit'); \
      var a = \$.NSRunningApplication.runningApplicationWithProcessIdentifier($pid); \
      a.isNil() ? false : a.terminate()" >/dev/null 2>&1 || true
  done
  wait_for_exit 6 "$@"
}

stop_running_instances() {
  local pids foreign pid
  pids="$(instance_pids)"
  foreign="$(foreign_pids)"

  if [ -n "$foreign" ]; then
    echo >&2
    echo "  ⚠  a copy of Dibs that is NOT this tree's build is running. Not touching it:" >&2
    for pid in $foreign; do
      printf '       pid %-7s up %-10s %s\n' \
        "$pid" "$(ps -o etime= -p "$pid" 2>/dev/null | tr -d ' ')" \
        "$(ps -o comm= -p "$pid" 2>/dev/null)" >&2
    done
    echo "       Dibs runs once per login, so this launch goes to THAT process: a signed bundle" >&2
    echo "       makes it hand over (it quits and relaunches into this build); a dev binary just" >&2
    echo "       exits and leaves it running. Quit it from its menu-bar icon to run dev." >&2
    echo >&2
  fi

  if [ -z "$pids" ]; then
    echo "  ·  nothing from this tree is running — nothing to stop." >&2
    return 0
  fi

  echo >&2
  echo "  ·  stopping the instance already running, so it cannot keep the chord:" >&2
  for pid in $pids; do
    printf '       pid %-7s up %s\n' "$pid" "$(ps -o etime= -p "$pid" 2>/dev/null | tr -d ' ')" >&2
  done

  # Unquoted on purpose: $pids is newline-separated and this is bash, which word-splits it. (zsh
  # would not, which is why this file's shebang is bash and not sh or zsh.)
  if ask_to_quit $pids; then
    # "within 6s of" and not "because of": all this measured is that the process went away inside
    # the window. If the user happened to quit it from the tray in the same six seconds the outcome
    # is identical and so is the right thing to print.
    #
    # The printed line used to end "— the clean route, so its own shutdown ran", which is exactly
    # the inference the paragraph above disclaims: nothing here can see whether the quit request is
    # what did it, and in a harness where the pid was never signalled at all this arm still fired.
    # A label that can describe an untrue state is the defect this round is about, so it says what
    # it measured and no more.
    echo "       gone within 6s of the quit request. Whether the request is what did it is not" >&2
    echo "       measured — a quit from the menu-bar icon lands in this same arm." >&2
    echo >&2
    return 0
  fi

  echo "       no answer to the quit request within 6s — sending SIGTERM." >&2
  kill $pids 2>/dev/null || true
  if wait_for_exit 6 $pids; then
    echo "       gone. NOTE: SIGTERM is unhandled, so this exit ran no destructors." >&2
    echo >&2
    return 0
  fi

  cat >&2 <<EOF

  ✖  STILL RUNNING after a quit request and a SIGTERM, 12s in total: $(echo $pids | tr '\n' ' ')

     Not escalating to SIGKILL, and not launching on top of it. Either would be worse than
     stopping here:
       • SIGKILL ends the process mid-write. The store survives it — that is what SQLite's
         journal is for — but recovery is a banner the user has to read, and this script is
         not entitled to spend that on your behalf.
       • launching anyway hands the launch to the process that would not quit (Dibs runs
         once per login), so you get one copy and it is the old one — the exact bug this
         stop exists to prevent: you test the build you replaced.

     Your call, with the cost stated:
       kill -9 $(echo $pids | tr '\n' ' ')      # then re-run. May leave a recovery banner.
       # or quit it from the menu-bar icon, which is the clean route.

EOF
  return 1
}

# ──────────────────────────────────────────────────────────────────────────────
# What did we just launch?
#
# This is the whole point of round 7. "i dont see the new version running" is unanswerable without a
# fact that differs between two builds, so print several that do: the commit, whether the tree is
# dirty, the bundle executable's mtime and content hash, the signing authority, and the pid with its
# age. A one-minute age next to a fresh mtime is the proof; an hours-old age is the bug.
#
# Every fact in this block is read out of the THING BEING DESCRIBED — the bundle on disk — because
# that is the only way the answer cannot be about a different build. See bundle_stamp below for the
# number this block deliberately does NOT print, and why.
git_identity() {
  local sha dirty=""
  sha="$(git rev-parse --short HEAD 2>/dev/null)" || sha=""
  [ -z "$sha" ] && { echo "not a git checkout"; return 0; }
  if [ -n "$(git status --porcelain 2>/dev/null)" ]; then dirty=" +dirty"; fi
  echo "$sha$dirty"
}

idline() { printf '      %-12s %s\n' "$1" "$2"; }

# Does THIS bundle carry a build identity? Read out of the bundle's own binary.
#
# ── The number is deliberately NOT printed here, and the previous version of this file printing it
#    was the worst defect in the change.
#
#    `src-tauri/build.rs` writes a counter to `target/.dibs-build-number` and bakes its value into
#    the binary it is building. Those are two different things, and this script can only see the
#    first one. The file is a MUTABLE GLOBAL: every run of build.rs bumps it, whether or not a
#    bundle comes out the other end, and build.rs re-runs whenever an input of the binary changed —
#    under `cargo test` and `cargo clippy` as much as under `tauri build`, and `cargo clippy` bumps
#    it while producing no binary at all. So the file's value and the bundle's baked value agree
#    only until the next cargo command after an edit. It is an IDENTITY WITH GAPS, not a count of
#    builds, and nothing here may call it one.
#
#    Measured in this tree, which is the case that settles it: the counter read 8, written 14:22,
#    while the bundle the user is actually running was built at 13:44 — and
#    `grep -a -F 'build unnumbered'` finds ZERO occurrences in that bundle executable against one in
#    `target/debug/dibs`. The bundle predates the stamp entirely: the app running from it reports
#    NO build number, while this script was confidently printing 8 for it.
#
# ── What IS readable from the file is whether the stamp code is compiled into it at all. The two
#    markers below are literals that exist only in `app_info`'s `build_label`, so finding either
#    means the binary carries its own identity; finding neither means it does not. A rename on the
#    sibling's side degrades this to "none", which understates rather than lies — the safe direction.
#
#    `grep -a` rather than `strings`: one process instead of two, and no minimum-length rule. The
#    `-a` is LOAD-BEARING, and the reason is not the one you would guess — so it is measured here
#    rather than asserted, because the first version of this comment asserted it and was wrong.
#
#    What `-a` does NOT buy, measured on this bundle: nothing. `/usr/bin/grep` is BSD grep 2.6.0 and
#    it finds the bundle identifier four times in the bundle executable with or without `-a`, `-q` and
#    `-c` both, even though the first NUL byte is at offset 5 of 27 MB. On the grep `run.sh` resolves
#    today, `-a` changes no answer.
#
#    What it DOES buy, measured: anyone who runs this probe by hand gets a different grep. In the
#    agent shells on this machine `grep` is a function that shims to ugrep, and ugrep WITHOUT `-a`
#    returns rc=1 and prints nothing for `build unnumbered` against `target/debug/dibs` — a binary
#    that IS stamped. So the same command, pasted into the shell the next reader is standing in,
#    reports a stamped binary as unstamped, silently, with the alarming answer. With `-a` it is
#    correct in both. That is `TKT-079`'s family: a probe whose output when broken is byte-identical
#    to a true negative, and whose rule is that an assertion about a built artefact uses `grep -a` or
#    `rg` on an explicit file. BSD grep's own binary handling is file-dependent — TKT-079 measured a
#    `.js` file where `-c` and `-q` DID return 1 for a string that was present — so `-a` is also
#    insurance against the next file, not only against the next shell.
#
# ── A probe that can only say "absent" is a probe you cannot tell from a broken one. So the absence
#    is never reported on its own: a control string that MUST be in any build of the app is checked in
#    the same function, and if that is missing too then the answer is "this probe is broken", not
#    "no stamp". `dibs.db` is the control — the store's filename (`store::HISTORY_FILE`), present in
#    both the stamped and the unstamped binary, and it cannot leave the product without the store
#    leaving with it.
bundle_stamp() {
  resolve_paths
  if [ -z "$BUNDLE_EXE" ] || [ ! -f "$BUNDLE_EXE" ]; then echo "no bundle"; return 0; fi
  if LC_ALL=C grep -q -a -F -e 'build unnumbered' -e 'commit state unknown' "$BUNDLE_EXE"; then
    echo "present"
  elif LC_ALL=C grep -q -a -F 'dibs.db' "$BUNDLE_EXE"; then
    echo "absent"
  else
    echo "probe broken"
  fi
}

# Facts about the bundle, printed wherever one is useful: `bundle` mode and after a launch. Kept in
# one function so the two cannot drift — a corrected number restated in a second place drifts again.
#
# The process line is INSIDE this function for exactly that reason. It used to be bolted on after
# each of the two call sites, and the two had already drifted: one labelled it "process" and waited
# up to 10s with a NOT RUNNING arm and the stale-build hint, the other labelled it "running" with no
# wait and a bare "no". Two labels for one fact, in the one callout a reader consults to answer
# "what am I looking at" — which is the drift this function's own comment promises to prevent.
#
#   print_bundle_identity         # report what is running now, no waiting
#   print_bundle_identity wait    # poll up to 10s first, and add the stale-build hint
#
# The wait exists because `open` does not wait for the process it starts, so a launch reports
# NOT RUNNING without it. The hint rides with the wait and not with the no-wait form on purpose:
# after a launch, minutes of uptime means the old build kept the chord and is the single most
# useful thing this script can tell you. In `bundle` mode, which reports what is on disk without
# building, minutes of uptime is the expected answer and the same sentence would be noise.
print_bundle_identity() {
  resolve_paths
  local cs="" wait_for_process="${1:-}" waited=0 pids="" pid
  case "$(bundle_stamp)" in
    present)
      idline "build stamp" "present — this binary carries its own build number."
      idline "" "Only the app can be asked for it: Settings → About. The two"
      idline "" "lines below are what THIS terminal can pin the bundle with."
      ;;
    absent)
      idline "build stamp" "NONE — this bundle carries no build identity."
      idline "" "It was built before the stamp existed, so the app running from"
      idline "" "it reports no build number either. Nothing here can supply one;"
      idline "" "\`./run.sh signed\` is what gives this bundle a number."
      ;;
    "probe broken")
      idline "build stamp" "CANNOT TELL — the check itself is broken, not the bundle."
      idline "" "A string that must be in any build of the app is missing from this"
      idline "" "one, so a 'no stamp' answer here would be about the check. Read"
      idline "" "bundle_stamp in run.sh before believing anything on this line."
      ;;
  esac
  # Labelled "checkout", not "commit", and the distinction is the whole point of this block.
  # git_identity reads the WORKING TREE's HEAD. A bundle built an hour ago need not match it, and
  # under a heading that says "present: <bundle>" a bare "commit" line reads as the bundle's own —
  # which is a label that is false about the thing it sits under, the exact harm this stamp exists
  # to end. Only the app can report the commit ITS binary was built from; the `present` branch above
  # says so. Extracting the sha from the binary was considered and rejected: a grep for a 7-hex
  # needle in a constant pool is a probe that can match the wrong thing and would be believed.
  idline "checkout" "$(git_identity) — the tree NOW, which an older bundle need not match"
  if [ -n "$BUNDLE_EXE" ] && [ -f "$BUNDLE_EXE" ]; then
    idline "built" "$(stat -f '%Sm' -t '%Y-%m-%d %H:%M:%S' "$BUNDLE_EXE")"
    idline "exe sha256" "$(shasum -a 256 "$BUNDLE_EXE" | cut -c1-16)"
  else
    idline "built" "(no bundle executable — nothing has been built in this tree)"
  fi
  cs="$(codesign -dvv "$APP_BUNDLE_ABS" 2>&1 | grep -E 'Identifier|Authority' \
        | tr '\n' ' ' | sed 's/ *$//')" || cs=""
  if [ -n "$cs" ]; then idline "signature" "$cs"; fi

  # One label — "process" — whichever call site this is.
  if [ "$wait_for_process" = "wait" ]; then
    while [ "$waited" -lt 50 ]; do
      pids="$(instance_pids)"
      if [ -n "$pids" ]; then break; fi
      sleep 0.2
      waited=$((waited + 1))
    done
  else
    pids="$(instance_pids)"
  fi

  if [ -z "$pids" ]; then
    if [ "$wait_for_process" = "wait" ]; then
      idline "process" "NOT RUNNING after 10s. The launch did not take — read the output above."
    else
      idline "process" "not running"
    fi
  else
    for pid in $pids; do
      idline "process" "pid $pid, up $(ps -o etime= -p "$pid" 2>/dev/null | tr -d ' ')"
    done
    if [ "$wait_for_process" = "wait" ]; then
      echo "      ↑ 'up' should read seconds. Minutes or hours means you are looking at an old build."
    fi
  fi
}

announce_launch() {
  resolve_paths

  echo
  echo "───── what is now running"
  # `wait` because `open` does not wait for the process it starts: without it this reports
  # NOT RUNNING for a launch that is about to succeed. The poll, the NOT RUNNING arm and the
  # stale-build hint all live in print_bundle_identity now, so this site and `bundle` mode cannot
  # disagree about what to call the fact or how hard to look for it.
  print_bundle_identity wait
  echo
}

require_deps() {
  [ -d node_modules ] && return 0
  echo "ERROR: node_modules is missing. Run: npm install" >&2
  exit 1
}

# ──────────────────────────────────────────────────────────────────────────────
# The exceptional clean build
#
# Normal signed builds keep Cargo's dependency and incremental state. Rust already tracks every
# source, feature and build-script input; deleting those objects before every launch bought no
# correctness and turned a normal edit into minutes of work. `signed-clean` exists for the rare
# stale-artifact investigation and removes Dibs's crate only. A bare `cargo clean` is still wrong in
# a worktree where src-tauri/target may be a symlink: it can delete the link and strand the cache.
clean_app_artifacts() {
  cat <<'EOF'
==> clean signed build: removing Dibs's own compiled artifacts.
    Dependencies remain cached. Routine iteration should use: ./run.sh signed
EOF
  ( cd src-tauri && cargo clean -p dibs )
}

# ──────────────────────────────────────────────────────────────────────────────
# Do the expensive compile BEFORE anything is killed
#
# ── Why this exists at all, and it is not an optimisation.
#
#    The first version of this mode was `stop` → `full_rebuild` → build → launch. So the clipboard
#    manager was DEAD for the whole ~2m30s compile, and capture has no catch-up path: it is a 200 ms
#    `changeCount` poll (src-tauri/src/capture/poller.rs, whose own header says a copy made while
#    capture is off "is not captured retroactively"), and the only backfill in the tree is the search
#    index. Every copy made in that window was permanently gone. In a product whose first promise is
#    the history you cannot lose, that is the one cost not worth paying for a tidier script. Worse:
#    if the build then FAILED, `set -e` exited with the user's copy killed and nothing relaunched,
#    from a command whose entire purpose was to hand them a newer one.
#
#    Building first fixes both. The old instance captures throughout the compile, the window shrinks
#    to the second pass below, and a failed compile never reaches the kill at all.
#
# ── Why the build runs exactly once.
#
#    `scripts/dev-bundle.sh --sign-existing` owns identity lookup, signing, verification and launch,
#    but deliberately skips its normal build. This function creates the app first while the old copy
#    is alive. After the stop, signing and `open` take seconds and no source is compiled in the
#    clipboard-capture gap. The app bundle alone is requested: a development launch never consumes
#    the DMG that tauri.conf.json also lists for releases.
#
# ── What the old instance is holding while this runs, since it is still alive now.
#
#    The SQLite store: it has the database open the whole time, and the build does not want it. The
#    store is ~/Library/Application Support/com.ataiva.dibs/dibs.db — outside the repo, outside
#    target/ — and this mode runs no tests; the store code's own tests use temp dirs. No contention.
#
#    The chord: the old instance holds the global hotkey for the whole compile, which is a GAIN over
#    the previous order, where the chord was unbound for those 2m30s. It is released when it quits,
#    before the new instance asks — and that order matters, because registration happens once at
#    startup (hotkeys::registry::bind_all_from_settings, called from lib.rs:252) and is NEVER
#    retried. Launching the new one first and killing the old one after would mean a zero-second
#    capture gap and a permanently dead chord. That is why the stop stays before the launch.
#
#    Its own executable: the build replaces the bundle this process is running FROM. Checked, because
#    assuming it is fine is how this breaks. (a) The kernel permits it — opening the live bundle
#    executable O_WRONLY and O_RDWR while pid 45320 executed it both succeeded, so there is no
#    ETXTBSY here; nothing was written. (b) It is replaced by UNLINK, not by truncation, so the old
#    process keeps its own inode and its mapped pages: the .app's birth time equals the build's
#    time (13:44:15) while its parent directory's birth time is two hours older, i.e. tauri's bundler
#    recreates the .app rather than overwriting files inside it. Residual risk if a future bundler
#    writes in place instead: the old instance could die mid-build — which is exactly what the
#    previous order did deliberately, every time, so the worst case here is the old order's
#    certainty.
compile_bundle() {
  echo "==> fast signed build: Vite + incremental Rust + one app bundle"
  echo "    TypeScript checking stays in ./run.sh check/gates; no DMG is built here."
  echo "    The old copy keeps capturing until this succeeds."
  npm run tauri -- build --debug --bundles app \
    --config '{"build":{"beforeBuildCommand":"npm run build:fast"}}'
}

# Printed only if we got into the stop-and-launch phase and nothing from this tree is running at the
# end of it. Without this, a failed re-link or a failed `codesign` exits under `set -e` with no copy
# running and no message.
#
# The second test is the one that keeps this honest in both directions. The flag alone would make this
# fire on the stubborn-process refusal, where the old instance is deliberately STILL RUNNING and still
# capturing — telling that user nothing is running would be false, and the refusal block above has
# already named the pid and the `kill -9`. So the condition is "we reached the stop AND there is
# nothing up now", which also covers the partial case where one of two pids went and one did not.
relaunch_hint() {
  [ "${STOPPED_WITHOUT_RELAUNCH:-0}" = 1 ] || return 0
  [ -z "$(instance_pids)" ] || return 0
  cat >&2 <<EOF

  ✖  The old copy was stopped and the launch did not complete, so NOTHING is running
     and nothing is capturing your clipboard right now.

     Get a running app back, in order of least effort:
       open "$(bundle_path)"     # launches the bundle already on disk
       ./run.sh signed                                           # or rebuild, from the error above

EOF
}

case "${1:-}" in
  web)
    require_deps
    echo "==> npm run dev:web   (fixtures only; no global hotkeys, so nothing can clash)"
    exec npm run dev:web
    ;;

  dev)
    require_deps
    stop_running_instances || exit 1
    warn_if_chord_is_taken
    cat >&2 <<'EOF'
  ⚠  PASTE-BACK CANNOT BE TESTED IN THIS MODE, and the symptom does not say so.

     macOS grants Accessibility per CODE SIGNATURE. Every `tauri dev` rebuild produces a
     new one, so the grant goes stale and paste-back silently stops working. You would
     re-grant on every rebuild, and in between you would be debugging paste code that is
     fine. Use `./run.sh signed` for anything permission-gated.

EOF
    # No identity line after this one, and no full rebuild: `npm run tauri dev` does not return —
    # it holds the app in the foreground — so there is nothing to print afterwards, and a 2m30s
    # recompile would destroy the only reason this mode exists. `signed` is the trustworthy build.
    #
    # This mode stops BEFORE building, unlike `signed`, and so it does have a capture gap — the
    # length of one incremental build. It is not split the way `signed` is because `tauri dev`
    # compiles and launches as one process that never returns, so there is no point between the two
    # for a stop to go. Order of seconds rather than minutes, and `dev` is the mode you reach for
    # when you are iterating rather than when you are using Dibs to keep things.
    echo "  ·  this tree is at commit $(git_identity); cargo build here is INCREMENTAL."
    echo "==> npm run tauri dev"
    exec npm run tauri dev
    ;;

  signed|signed-clean)
    require_deps
    warn_if_chord_is_taken
    # Check before the expensive build and, more importantly, before stopping the working copy.
    # dev-bundle.sh remains the one author of identity lookup and its remediation text.
    bash scripts/dev-bundle.sh --check-identity
    cat <<'EOF'
==> order: BUILD ONCE, then STOP the old copy, then SIGN and LAUNCH.
    The running copy keeps capturing throughout compilation. A failed build leaves it
    running, and the post-build phase compiles nothing.
EOF
    [ "$1" = signed-clean ] && clean_app_artifacts
    compile_bundle
    # Armed BEFORE the stop, not after, because `stop_running_instances` can stop one of two pids and
    # still return 1 — in which case something was killed and the old code would have exited with no
    # word about it. relaunch_hint checks what is actually running, so arming it early costs nothing.
    trap relaunch_hint EXIT
    STOPPED_WITHOUT_RELAUNCH=1
    stop_running_instances || exit 1
    echo "==> signing and launching the bundle already built (no second compile)"
    echo "    First run with this identity will prompt for Accessibility:"
    echo "      System Settings → Privacy & Security → Accessibility"
    echo "    To re-test that prompt from scratch: tccutil reset Accessibility $DIBS_IDENTIFIER"
    # Not `exec`: dev-bundle.sh ends in `open`, which returns as soon as Launch Services has the
    # request, so there is a moment afterwards in which to identify the process that started.
    bash scripts/dev-bundle.sh --sign-existing
    STOPPED_WITHOUT_RELAUNCH=0
    announce_launch
    ;;

  bundle)
    app="$(bundle_path)"
    resolve_paths
    if [ -d "$app" ]; then
      echo "present: $app"
      # `codesign -dvv` writes to stderr, which is why print_bundle_identity redirects rather than
      # suppresses it: the Authority line is the whole point — an ad-hoc signature here is why a
      # grant went stale. The `checkout` line is the tree's CURRENT commit, which is not necessarily
      # the one this bundle was built from; `built` and `exe sha256` are what pin the bundle itself.
      # No `wait` argument: this mode reports what is on disk and what is running right now, and
      # polling for ten seconds for a process nobody just launched would be waiting for nothing.
      print_bundle_identity
    else
      echo "absent: $app"
      echo "build it with: ./run.sh signed"
    fi
    ;;

  test)
    shift
    if [ "$#" -gt 0 ]; then
      case "$1" in
        -*) echo "==> incremental Rust tests: cargo test $*"; exec bash scripts/cargo-test.sh -j 2 "$@" ;;
        *)  echo "==> incremental library tests matching: $1"; exec bash scripts/cargo-test.sh -j 2 --lib "$@" ;;
      esac
    fi
    echo "==> complete incremental Rust test suite"
    exec bash scripts/cargo-test.sh -j 2
    ;;

  check)
    require_deps
    # "three of the five", not six. The gate count is five — AGENTS.md §4, STATUS.md and
    # README.md all say five, and §4 lists exactly five commands. The browser tier is a sixth
    # thing `./run.sh gates` runs, not a sixth gate. This line said "six" and was wrong under
    # either reading, because `npm run check` runs three commands however you count the total.
    echo "==> npm run check   (tsc + vitest + cargo test — three of AGENTS.md §4's five gates)"
    exec npm run check
    ;;

  gates)
    require_deps
    # `-j 2` and `--maxWorkers=2` are mandatory on this machine, not a preference: a third
    # concurrent build queues on the lock and a wider vitest run exhausts memory. AGENTS.md §4.
    #
    # `npm run test:web` is BARE on purpose. `--maxWorkers` is not a Playwright option:
    # `npm run test:web -- --maxWorkers=2` reaches Playwright, which exits "unknown option" having
    # run NOTHING while looking like a pass. playwright.config.ts already pins workers: 2.
    fail=0
    run() {
      local name="$1"; shift
      echo
      echo "───── $name"
      if "$@"; then echo "      ok"; else echo "      FAILED"; fail=1; fi
    }
    run "typecheck"        npm run typecheck
    run "vitest"           npm test -- --maxWorkers=2
    run "cargo test"       bash scripts/cargo-test.sh -j 2
    run "clippy"           bash -c 'cd src-tauri && cargo clippy --all-targets -j 2 -- -D warnings'
    run "check:contracts"  npm run check:contracts
    echo
    echo "───── browser tier (npm run test:web)"
    # Deliberately NOT reported by exit code. The reporter prints `0 FAILED` while exiting 1 on a
    # collection-time error, and ONE undefined step zeroes all five buckets — so a zero in FAILED
    # is only meaningful beside a NON-ZERO in passed. Both are printed; read them together.
    tier_log="$(mktemp -t dibs-tier)"
    npm run test:web >"$tier_log" 2>&1 || true
    grep -E '^[[:space:]]+[0-9]+[[:space:]]+(passed|FAILED|@fails-today|@pending-fixture|@pending-harness)' \
      "$tier_log" || {
        echo "      could not find the bucket summary — read $tier_log in full"
        fail=1
      }
    echo
    echo "      ↑ read these together: 0 FAILED means nothing unless passed is non-zero."
    echo "      full log: $tier_log"
    echo
    [ "$fail" -eq 0 ] && echo "all gates ok (browser tier buckets above are yours to read)" \
                      || echo "at least one gate FAILED — see above"
    exit "$fail"
    ;;

  ""|-h|--help|help)
    usage
    ;;

  *)
    echo "unknown mode: $1" >&2
    echo >&2
    usage >&2
    exit 1
    ;;
esac
