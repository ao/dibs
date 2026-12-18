#!/usr/bin/env bash
# Run Dibs's heavy work (builds, tests, gates) on an EC2 Linux host instead of this Mac.
#
#   scripts/ec2/builder.sh up                 start the host and wait until SSM can reach it
#   scripts/ec2/builder.sh provision          install the toolchain on it (idempotent)
#   scripts/ec2/builder.sh gates [--head]     clippy, cargo test, tsc, vitest, contracts, name check, dash check, licences
#   scripts/ec2/builder.sh run [--head] CMD   CMD in the synced tree, as `builder`
#   scripts/ec2/builder.sh pull PATH...       copy generated files back from that tree
#   scripts/ec2/builder.sh down               stop the host (the disk, and so the cache, is kept)
#
#   scripts/ec2/builder.sh --pool NAME gates|run|pull|up|down ...   the same, on pool builder NAME
#   DIBS_BUILDER=pool:NAME scripts/ec2/builder.sh ...               the same, as a variable
#   DIBS_BUILDER=docker:NAME scripts/ec2/builder.sh ...             the same, in local container NAME
#                                                                      (scripts/container/local-builder.sh)
#
# Which host. By default the one shared builder, `dibs-linux-builder`, which every stream shares and
# which keeps its disk when stopped. With a pool name, a builder of the stream's own from the pool
# (scripts/ec2/pool.sh): launched on first use (spot where there is capacity, else on-demand) from
# the pool's AMI, so the toolchain and a warm target are already there; it terminates itself after
# 30 minutes with no command, disk and all. `pull` never launches one: it needs the builder the last
# `run` used, and fails if that one has gone. A pool builder that disappears while a `gates` or `run`
# waits on it (a spot interruption) is replaced once and the command run again from the start;
# DIBS_POOL_RETRY=0 turns that off.
#
# Every `gates` and `run` first prunes the targets of trees idle for two days and checks the disk
# (`scripts/target-budget.sh`; the maintainer's ../dibs-spec/app-docs/superpowers/AGENTS.md, "Build
# directories and disk"); DIBS_TARGET_PRUNE=0 skips the pruning.
#
# Why: the user's rule from 2026-10-26 is that nothing resource-intensive runs on this Mac, the local
# Docker container included. The hosts live in the AWS account of the profile DIBS_EC2_PROFILE
# names: a private value of the maintainer's, from the environment or the maintainer env file
# (scripts/maintainer-paths.sh), with no default, so without it this script refuses before it asks
# AWS anything. The account needs VPC Block Public Access off, or SSM cannot reach the builders: from
# 2026-11-21 an account with it on kept them out, and the container route stood in, until the
# builders moved to another account on 2026-12-14.
#
# Exposure: none. The hosts' security group has no inbound rules, and they have no SSH key. They are
# reached only through SSM (`send-command`). The tree goes in, and the output comes out, through a
# private bucket that has Block Public Access on and a TLS-only policy. Everything is tagged
# `Project=dibs-build`.
#
# The working tree goes over uncommitted by default, the same way `devops-container.sh` sends it.
# `--head` sends `git archive HEAD` instead, stored under the commit's id, so several builders running
# one commit (the release gate's fan-out) upload it once. DIBS_TREE names the tree's directory on
# the host (~/work/<tree>) when the worktree's own name is not wanted (pool.sh's bake uses `.seed`).
set -euo pipefail
cd "$(dirname "$0")/../.."

usage() { sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

POOL=""
case "${DIBS_BUILDER:-shared}" in
  shared | "") ;;
  pool:?*) POOL="${DIBS_BUILDER#pool:}" ;;
  # A container on this Mac instead of EC2 (scripts/container/local-builder.sh). Handed over before
  # lib.sh is sourced: lib.sh asks STS for the account to name the bucket as it loads, so with no
  # AWS network even the container route exited 255 (2026-12-11, the after-0.5.1 spec's item 9).
  docker:?*) exec bash scripts/container/local-builder.sh "${DIBS_BUILDER#docker:}" "$@" ;;
  *) echo "DIBS_BUILDER is 'shared', 'pool:NAME' or 'docker:NAME', not '$DIBS_BUILDER'" >&2; exit 2 ;;
esac
. scripts/ec2/lib.sh
if [ "${1:-}" = --pool ]; then
  [ -n "${2:-}" ] || usage
  POOL="$2"
  shift 2
fi

NAME_TAG="${DIBS_EC2_NAME:-dibs-linux-builder}"
TREE="${DIBS_TREE:-$(basename "$PWD")}"
# Keys of the bucket that belong to one builder: two builders running one tree at once must not share them.
SUFFIX=""
[ -z "$POOL" ] || SUFFIX="@pool-$POOL"

instance_id() {
  aws ec2 describe-instances \
    --filters "Name=tag:Name,Values=$NAME_TAG" "Name=tag:Project,Values=dibs-build" \
              "Name=instance-state-name,Values=pending,running,stopping,stopped" \
    --query 'Reservations[].Instances[].InstanceId' --output text | awk '{print $1}'
}

if [ -n "$POOL" ]; then
  case "${1:-}" in
    up) exec bash scripts/ec2/pool.sh up "$POOL" ;;
    down) exec bash scripts/ec2/pool.sh down "$POOL" ;;
    pull) IID="$(bash scripts/ec2/pool.sh iid "$POOL")" ||
      { echo "no running pool builder '$POOL' to pull from: it terminates after its idle time" >&2; exit 1; } ;;
    gates | run | provision) IID="$(bash scripts/ec2/pool.sh ensure "$POOL")" ;;
    *) usage ;;
  esac
else
  IID="$(instance_id)"
  [ -n "$IID" ] || { echo "no instance tagged Name=$NAME_TAG, Project=dibs-build" >&2; exit 1; }
fi

# The tree, as a tar, into the bucket; prints its key. The working tree leaves out ./.superpowers,
# the untracked plan ledger, which no check may scan (the 0.5.1 plan's pre-flight F16).
push_tree() {
  local key
  if [ "${1:-}" = --head ]; then
    key="trees/commit-$(git rev-parse HEAD).tar"
    aws s3api head-object --bucket "$BUCKET" --key "$key" >/dev/null 2>&1 ||
      git archive HEAD | aws s3 cp - "s3://$BUCKET/$key" --only-show-errors
  else
    key="trees/$TREE$SUFFIX.tar"
    COPYFILE_DISABLE=1 tar -c --no-xattrs --no-mac-metadata --exclude=./node_modules --exclude=./src-tauri/target \
      --exclude=./.git --exclude=./.superpowers --exclude=./release --exclude=./test-results --exclude=./playwright-report . |
      aws s3 cp - "s3://$BUCKET/$key" --only-show-errors
  fi
  echo "$key"
}

# gates.sh, into the bucket under its own content's id (so a run reads the copy it was started with);
# prints its key.
push_gates() {
  local key
  key="scripts/gates-$(git hash-object scripts/container/gates.sh).sh"
  aws s3api head-object --bucket "$BUCKET" --key "$key" >/dev/null 2>&1 ||
    aws s3 cp scripts/container/gates.sh "s3://$BUCKET/$key" --only-show-errors
  echo "$key"
}

# Sync the tree on the host and run `gates.sh` there, as `builder`, with $@ as its arguments.
remote_gates() {
  local key="$1" gkey="$2"
  shift 2
  # The builder's half goes over as a file rather than nested quoting, so the command `run` is
  # given can contain any quote it likes.
  local inner pool_env=""
  # A pool builder's fuzz pass starts from, and adds to, the pool's corpus in the bucket
  # (scripts/fuzz-gate.sh): its own disk goes when it terminates. For a `run` only: the gates never
  # fuzz, and their vitest runs fuzz-gate.test.mjs, which must not see it (fuzz-gate.sh says why).
  [ -z "$POOL" ] || [ "${1:-}" = gates ] || pool_env=" DIBS_FUZZ_CORPUS_S3=s3://$BUCKET/pool/fuzz-corpus.tar"
  # A pool builder from the pool's AMI holds a warm target and node_modules in ~/work/.seed
  # (scripts/ec2/pool.sh bake). The first tree to arrive takes them, by a rename, and what changed
  # since the bake is rebuilt as usual. A link is left where the target was: build scripts keep
  # absolute paths into their own OUT_DIR, and cargo rewrites only those it emits itself, tauri's
  # list of its permission files, under the seed's path, failed the first build that moved it
  # (2026-10-30). Through the link the old paths still resolve, and the tree's own target is a real
  # directory, which prune, sweep and `cargo clean` treat as before. The shared builder has no seed.
  # DIBS_TARGET_PRUNE=0 here skips gates.sh's pruning of idle trees' targets (never its disk guard).
  # DIBS_MIN_FREE_GB, when set, is that guard's level: the release gate lowers it to its floor once
  # it has checked the whole run's disk need (scripts/lib/gate-plan.mjs).
  local guard_env=""
  [ -z "${DIBS_MIN_FREE_GB:-}" ] || guard_env=" DIBS_MIN_FREE_GB=$(printf '%q' "$DIBS_MIN_FREE_GB")"
  inner="set -euo pipefail
export CARGO_BUILD_JOBS=\$(nproc) DIBS_TARGET_PRUNE=${DIBS_TARGET_PRUNE:-1}$pool_env$guard_env
tree=$(printf '%q' "$TREE")
if [ \"\$tree\" != .seed ] && [ -d ~/work/.seed ]; then
  mkdir -p ~/work/\"\$tree\"/src-tauri
  for p in src-tauri/target node_modules; do
    if [ ! -e ~/work/\"\$tree\"/\$p ] && [ -d ~/work/.seed/\$p ] && [ ! -L ~/work/.seed/\$p ] &&
      mv ~/work/.seed/\$p ~/work/\"\$tree\"/\$p 2>/dev/null; then
      [ \$p != src-tauri/target ] || ln -s ~/work/\"\$tree\"/\$p ~/work/.seed/\$p
      echo \"==> the AMI's warm \$p is now this tree's\" >&2
    fi
  done
fi
g=\$(mktemp /tmp/dibs-gates.XXXXXX)
trap 'rm -f \$g' EXIT
aws s3 cp s3://$BUCKET/$gkey \$g --only-show-errors
aws s3 cp s3://$BUCKET/$key - | bash \$g \"\$tree\" $(printf '%q ' "$@")"
  ssm_bash "set -euo pipefail
i=\$(mktemp /tmp/dibs-inner.XXXXXX)
trap 'rm -f \$i' EXIT
echo $(printf '%s' "$inner" | base64 | tr -d '\n') | base64 -d > \$i
chmod 644 \$i
sudo -u builder -H bash \$i"
}

# "$@", and on a pool builder that went away while it ran (ssm_bash's 75), once more on a new one.
retrying() {
  local rc=0
  "$@" || rc=$?
  if [ "$rc" -eq 75 ] && [ -n "$POOL" ] && [ "${DIBS_POOL_RETRY:-1}" = 1 ]; then
    echo "==> pool builder $POOL ($IID) went away; running the command again on a new one" >&2
    IID="$(bash scripts/ec2/pool.sh ensure "$POOL")"
    rc=0
    "$@" || rc=$?
  fi
  return "$rc"
}

case "${1:-}" in
  up)
    aws ec2 start-instances --instance-ids "$IID" --query 'StartingInstances[0].CurrentState.Name' --output text
    wait_online && echo "online: $IID" ;;
  down)
    aws ec2 stop-instances --instance-ids "$IID" --query 'StoppingInstances[0].CurrentState.Name' --output text ;;
  provision)
    wait_online
    ssm_bash "$(cat scripts/ec2/provision-linux.sh)" ;;
  gates)
    shift; key="$(push_tree "$@")"; gkey="$(push_gates)"; retrying remote_gates "$key" "$gkey" gates ;;
  run)
    shift; head=""; [ "${1:-}" = --head ] && { head=--head; shift; }
    key="$(push_tree $head)"; gkey="$(push_gates)"; retrying remote_gates "$key" "$gkey" bash -c "$*" ;;
  pull)
    # Bring files the host generated (fixtures, bindings) back into this tree, from the copy
    # the last `gates` or `run` left in ~/work/<tree>. Only the paths named are written.
    shift; [ $# -gt 0 ] || { echo "usage: $0 pull PATH..." >&2; exit 2; }
    # A key of its own per pull: the release gate's fan-out pulls from two builders at once.
    key="pulls/$TREE$SUFFIX-$$.tar"
    paths="$(printf '%q ' "$@")"
    inner="cd ~/work/$(printf '%q' "$TREE") && tar -c $paths | aws s3 cp - s3://$BUCKET/$key --only-show-errors"
    ssm_bash "sudo -u builder -H bash -c $(printf '%q' "$inner")" >/dev/null
    aws s3 cp "s3://$BUCKET/$key" - --only-show-errors | tar -x -v -f -
    aws s3 rm "s3://$BUCKET/$key" --only-show-errors || true ;;
  *)
    usage ;;
esac
