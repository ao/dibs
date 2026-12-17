#!/usr/bin/env bash
# scripts/ec2/pool.sh — Dibs's EC2 builder pool: a Linux builder of a stream's own, on demand.
#
#   scripts/ec2/pool.sh up NAME          pool builder NAME, launched if there is none; waits for SSM
#   scripts/ec2/pool.sh ensure NAME      the same, printing only its instance id (builder.sh uses it)
#   scripts/ec2/pool.sh iid NAME         its instance id if it is running; launches nothing
#   scripts/ec2/pool.sh status           every pool builder: its state, type, market, last command and
#                                        price, and what the pool costs an hour
#   scripts/ec2/pool.sh down NAME...     terminate those pool builders
#   scripts/ec2/pool.sh down-all         terminate every pool builder (never the shared builder)
#   scripts/ec2/pool.sh reap [--dry-run] [MINUTES]   terminate the pool builders with no command for
#                                        MINUTES (30; 10 to 180): the on-instance watchdog's job, done
#                                        from outside
#   scripts/ec2/pool.sh bake             a new pool AMI from HEAD: the toolchain, the caches, a warm
#                                        target (pruning to the newest DIBS_POOL_KEEP_AMIS, 2)
#   scripts/ec2/pool.sh amis             the pool's AMIs
#   scripts/ec2/pool.sh cost NAME...     what those pool builders have cost since they launched
#   scripts/ec2/pool.sh corpus-from-shared   copy the shared builder's fuzz corpus to the pool's (read only there)
#
# A stream uses it through builder.sh, never directly:
#
#   scripts/ec2/builder.sh --pool my-stream gates --head
#   DIBS_BUILDER=pool:my-stream scripts/ec2/builder.sh run --head "cargo test --test x"
#
# What a pool builder is.
# - An instance tagged Project=dibs-build, Pool=<name>, Name=dibs-pool-<name>. The shared builder
#   has no Pool tag, and every command here also refuses its name, so nothing here can touch it.
# - Launched from the newest pool AMI (`bake`), or from plain Ubuntu 24.04 when there is none, which
#   it then provisions (scripts/ec2/provision-linux.sh, as the shared builder was): the slow path.
# - Spot first (one-time, terminate on interruption), over DIBS_POOL_TYPES in order and each type's
#   zones cheapest first; on-demand when no spot capacity is found (DIBS_POOL_MARKET=on-demand
#   skips spot). The default type is c7i.8xlarge, the shared builder's: 32 vCPUs, so the gates'
#   parallelism, timings and baselines are the ones the shared builder has; the others are the same
#   32 vCPUs on x86_64.
# - At most DIBS_POOL_MAX (6) running at once; a launch past that waits for one to go, up to
#   DIBS_POOL_WAIT_MINUTES (30).
# - It terminates itself after DIBS_POOL_IDLE_MINUTES (30) with no SSM command running
#   (scripts/ec2/pool-userdata.sh): it is launched with InstanceInitiatedShutdownBehavior=terminate,
#   so nothing is left behind — no stopped instance, no volume. `reap` and `down-all` are the same
#   from outside.
#
# Exposure: none, as for the shared builder. The same security group (no inbound rule), no SSH key,
# IMDSv2 only, the shared builder's instance profile (SSM, and the build bucket only), an encrypted
# disk. The public IPv4 address the default subnet gives is for egress (crates.io, npm, rustup); no
# rule admits anything to it. AMIs are private and their snapshots encrypted.
#
# Bash 3.2 (the Mac's).
set -euo pipefail
cd "$(dirname "$0")/../.."
. scripts/ec2/lib.sh

PROJECT=dibs-build
SHARED_NAME="${DIBS_EC2_NAME:-dibs-linux-builder}"
MAX="${DIBS_POOL_MAX:-6}"
TYPES="${DIBS_POOL_TYPES:-c7i.8xlarge m7i.8xlarge c6i.8xlarge m6i.8xlarge}"
MARKET="${DIBS_POOL_MARKET:-spot}"
IDLE="${DIBS_POOL_IDLE_MINUTES:-30}"
DISK_GB="${DIBS_POOL_DISK_GB:-100}"
WAIT_MINUTES="${DIBS_POOL_WAIT_MINUTES:-30}"
KEEP_AMIS="${DIBS_POOL_KEEP_AMIS:-2}"
SG_NAME=dibs-builder-noingress
PROFILE_NAME=dibs-builder
BASE_AMI_PARAM=/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id
# One lock for every worktree on this Mac (their git common directory), around count-then-launch.
LOCK="$(cd "$(git rev-parse --git-common-dir)" && pwd)/dibs-pool.lock"
# Where a provisioning's and a bake's output go: the shared build state's folder, as
# scripts/target-budget.sh finds it (DIBS_SCRATCH, which lib.sh's maintainer env may set, else
# ${XDG_CACHE_HOME:-~/.cache}/dibs).
LOGS="${DIBS_SCRATCH:-${XDG_CACHE_HOME:-$HOME/.cache}/dibs}/streams/pool"

die() { echo "pool: $*" >&2; exit 1; }
say() { echo "pool: $*" >&2; }

valid_name() {
  case "$1" in "" | *[!a-z0-9-]* | -*) die "a pool builder's name is lower-case letters, digits and '-': '$1'" ;; esac
  [ ${#1} -le 48 ] || die "'$1' is longer than 48 characters"
  [ "dibs-pool-$1" != "$SHARED_NAME" ] || die "that is the shared builder's name"
}

with_lock() { if command -v lockf >/dev/null 2>&1; then lockf -k "$LOCK" "$@"; else flock "$LOCK" "$@"; fi; }

# On-demand Linux prices in us-east-1, USD an hour (the Pricing API, 2026-10-30).
od_price() {
  case "$1" in
    c7i.large) echo 0.08925 ;; c7i.4xlarge) echo 0.714 ;; c7i.8xlarge) echo 1.428 ;; c7i.12xlarge) echo 2.142 ;; c7i.16xlarge) echo 2.856 ;;
    m7i.8xlarge) echo 1.6128 ;; c6i.8xlarge) echo 1.36 ;; m6i.8xlarge) echo 1.536 ;; *) echo 0 ;;
  esac
}
spot_price() { # TYPE ZONE
  aws ec2 describe-spot-price-history --instance-types "$1" --availability-zone "$2" \
    --product-descriptions Linux/UNIX --start-time "$(date -u +%Y-%m-%dT%H:%M:%S)" \
    --query 'SpotPriceHistory[0].SpotPrice' --output text 2>/dev/null || echo 0
}

# Pool builders, one per line: id, pool name, state, type, market, launch time, zone, image kind,
# provisioned. STATES defaults to the ones that cost compute.
members() {
  aws ec2 describe-instances \
    --filters "Name=tag:Project,Values=$PROJECT" "Name=tag-key,Values=Pool" \
              "Name=instance-state-name,Values=${1:-pending,running}" \
    --query 'Reservations[].Instances[].[InstanceId,Tags[?Key==`Pool`]|[0].Value,State.Name,InstanceType,InstanceLifecycle,LaunchTime,Placement.AvailabilityZone,Tags[?Key==`PoolImage`]|[0].Value,Tags[?Key==`Provisioned`]|[0].Value,Tags[?Key==`Name`]|[0].Value]' \
    --output text | awk -F'\t' -v OFS='\t' -v shared="$SHARED_NAME" 'NF && $10 != shared { if ($5 == "None") $5 = "on-demand"; print }'
}
member_iid() { members | awk -F'\t' -v n="$1" '$2 == n { print $1; exit }'; }
member_field() { members | awk -F'\t' -v n="$1" -v f="$2" '$2 == n { print $f; exit }'; }

network() {
  SG="$(aws ec2 describe-security-groups --filters "Name=group-name,Values=$SG_NAME" "Name=tag:Project,Values=$PROJECT" \
    --query 'SecurityGroups[0].GroupId' --output text)"
  [ -n "$SG" ] && [ "$SG" != None ] || die "no security group $SG_NAME tagged Project=$PROJECT"
  # Refuse a group that admits anything: a pool builder is reached through SSM alone.
  [ "$(aws ec2 describe-security-groups --group-ids "$SG" --query 'length(SecurityGroups[0].IpPermissions)' --output text)" = 0 ] ||
    die "$SG_NAME ($SG) has an inbound rule; a pool builder takes none"
  VPC="$(aws ec2 describe-security-groups --group-ids "$SG" --query 'SecurityGroups[0].VpcId' --output text)"
}
subnet_in() { # ZONE
  aws ec2 describe-subnets --filters "Name=vpc-id,Values=$VPC" "Name=availability-zone,Values=$1" "Name=default-for-az,Values=true" \
    --query 'Subnets[0].SubnetId' --output text
}
# The zones that offer TYPE, cheapest spot price first for spot.
zones_for() { # TYPE MARKET
  local offered
  offered="$(aws ec2 describe-instance-type-offerings --location-type availability-zone \
    --filters "Name=instance-type,Values=$1" --query 'InstanceTypeOfferings[].Location' --output text | tr '\t' '\n' | sort)"
  if [ "$2" = spot ]; then
    aws ec2 describe-spot-price-history --instance-types "$1" --product-descriptions Linux/UNIX \
      --start-time "$(date -u +%Y-%m-%dT%H:%M:%S)" --query 'SpotPriceHistory[].[SpotPrice,AvailabilityZone]' --output text |
      sort -n | awk '{ print $2 }' | while read -r z; do if printf '%s\n' "$offered" | grep -qx "$z"; then echo "$z"; fi; done
  else
    printf '%s\n' "$offered"
  fi
}

pool_ami() {
  aws ec2 describe-images --owners self \
    --filters "Name=tag:Project,Values=$PROJECT" "Name=tag:Pool,Values=ami" "Name=state,Values=available" \
    --query 'sort_by(Images,&CreationDate)[-1].ImageId' --output text
}
base_ami() { aws ssm get-parameter --name "$BASE_AMI_PARAM" --query Parameter.Value --output text; }

# What a launch needs that no lock guards — the network, the image, each type's zones — looked up
# before the lock is taken, so that launches queue for the count and run-instances alone (a gate's
# fan-out launches six at once). Printed as shell assignments for launch() to read back.
prepare() {
  local ami kind=ami root types_csv subnets offers prices tries
  network
  ami="${DIBS_POOL_AMI:-}"
  [ -n "$ami" ] || [ "${DIBS_POOL_FROM_BASE:-0}" = 1 ] || ami="$(pool_ami)"
  if [ -z "$ami" ] || [ "$ami" = None ]; then ami="$(base_ami)"; kind=base; fi
  root="$(aws ec2 describe-images --image-ids "$ami" --query 'Images[0].RootDeviceName' --output text)"
  # One call each: the default subnets, where each type is offered, and every type's spot prices.
  types_csv="$(echo $TYPES | tr ' ' ',')"
  subnets="$(aws ec2 describe-subnets --filters "Name=vpc-id,Values=$VPC" "Name=default-for-az,Values=true" \
    --query 'Subnets[].[AvailabilityZone,SubnetId]' --output text)"
  offers="$(aws ec2 describe-instance-type-offerings --location-type availability-zone \
    --filters "Name=instance-type,Values=$types_csv" --query 'InstanceTypeOfferings[].[InstanceType,Location]' --output text)"
  prices=""
  [ "$MARKET" = on-demand ] || prices="$(aws ec2 describe-spot-price-history --instance-types $TYPES \
    --product-descriptions Linux/UNIX --start-time "$(date -u +%Y-%m-%dT%H:%M:%S)" \
    --query 'SpotPriceHistory[].[InstanceType,AvailabilityZone,SpotPrice]' --output text)"
  # Spot first, each type in DIBS_POOL_TYPES order and its zones cheapest first; then on-demand.
  tries="$(MARKET="$MARKET" TYPES="$TYPES" SUBNETS="$subnets" OFFERS="$offers" PRICES="$prices" python3 -I -c '
import os
rows = lambda v: [l.split("\t") for l in os.environ[v].splitlines() if l.strip()]
subnet = {az: sn for az, sn in rows("SUBNETS")}
offered = {(t, az) for t, az in rows("OFFERS")}
price = {(t, az): float(p) for t, az, p in rows("PRICES")}
out = []
for market in (["spot"] if os.environ["MARKET"] != "on-demand" else []) + ["on-demand"]:
    for t in os.environ["TYPES"].split():
        zones = sorted(az for (tt, az) in offered if tt == t and az in subnet)
        if market == "spot":
            zones = sorted((az for az in zones if (t, az) in price), key=lambda az: price[(t, az)])
        out += [f"{market}:{t}:{az}:{subnet[az]}" for az in zones]
print(" ".join(out))')"
  printf 'SG=%q VPC=%q AMI=%q KIND=%q ROOT=%q TRIES=%q\n' "$SG" "$VPC" "$ami" "$kind" "$root" "$tries"
}

# Launch pool builder NAME from what prepare() found ($2); prints its id. Holds the lock: count,
# then launch.
launch() {
  local name="$1" ami kind root ud market type zone subnet iid out waited=0 running try
  eval "$2"
  ami="$AMI" kind="$KIND" root="$ROOT"
  iid="$(member_iid "$name")"
  [ -z "$iid" ] || { echo "$iid"; return 0; }
  while :; do
    running="$(members | grep -c . || true)"
    [ "$running" -ge "$MAX" ] || break
    [ $waited -lt $((WAIT_MINUTES * 60)) ] || die "$running pool builders are running, the most DIBS_POOL_MAX allows ($MAX); waited ${WAIT_MINUTES} min"
    [ $waited -gt 0 ] || say "$running pool builders are running, the most allowed ($MAX); waiting for one to go"
    sleep 30
    waited=$((waited + 30))
  done
  ud="$(mktemp "${TMPDIR:-/tmp}/dibs-pool-ud.XXXXXX")"
  sed -e "s/__IDLE_MINUTES__/$IDLE/" -e "s/__HYDRATE__/${DIBS_POOL_HYDRATE:-1}/" scripts/ec2/pool-userdata.sh >"$ud"
  for try in $TRIES; do
        market="${try%%:*}" try="${try#*:}"
        type="${try%%:*}" try="${try#*:}"
        zone="${try%%:*}" subnet="${try#*:}"
        local mo=()
        [ "$market" = spot ] && mo=(--instance-market-options 'MarketType=spot,SpotOptions={SpotInstanceType=one-time,InstanceInterruptionBehavior=terminate}')
        if out="$(aws ec2 run-instances --image-id "$ami" --instance-type "$type" --subnet-id "$subnet" \
          --security-group-ids "$SG" --iam-instance-profile "Name=$PROFILE_NAME" \
          --instance-initiated-shutdown-behavior terminate \
          --metadata-options 'HttpTokens=required,HttpPutResponseHopLimit=1,HttpEndpoint=enabled' \
          --block-device-mappings "[{\"DeviceName\":\"$root\",\"Ebs\":{\"VolumeSize\":$DISK_GB,\"VolumeType\":\"gp3\",\"Iops\":6000,\"Throughput\":500,\"Encrypted\":true,\"DeleteOnTermination\":true}}]" \
          --user-data "file://$ud" \
          --tag-specifications \
            "ResourceType=instance,Tags=[{Key=Name,Value=dibs-pool-$name},{Key=Project,Value=$PROJECT},{Key=Pool,Value=$name},{Key=PoolImage,Value=$kind}]" \
            "ResourceType=volume,Tags=[{Key=Name,Value=dibs-pool-$name},{Key=Project,Value=$PROJECT},{Key=Pool,Value=$name}]" \
          ${mo[@]+"${mo[@]}"} --count 1 --query 'Instances[0].InstanceId' --output text 2>&1)"; then
          rm -f "$ud"
          say "launched $name: $out, $type $market in $zone, from $ami ($kind)"
          echo "$out"
          return 0
        fi
        case "$out" in
          *InsufficientInstanceCapacity* | *SpotMaxPriceTooLow* | *MaxSpotInstanceCountExceeded* | *capacity* | *Unsupported*)
            say "no $market $type in $zone: $(printf '%s' "$out" | tail -n 1 | cut -c1-160)" ;;
          *) rm -f "$ud"; die "run-instances failed: $out" ;;
        esac
  done
  rm -f "$ud"
  die "no capacity for any of $TYPES, spot or on-demand"
}

# Install the toolchain on a builder that came from plain Ubuntu, once (the tag says it was done).
provision_if_base() { # IID NAME
  local kind prov
  kind="$(member_field "$2" 8)"
  prov="$(member_field "$2" 9)"
  [ "$kind" = base ] && [ "$prov" != yes ] || return 0
  local t0=$SECONDS log
  log="$LOGS/provision-$2-$(date -u +%Y%m%dT%H%M%S).log"
  mkdir -p "$(dirname "$log")"
  say "provisioning $2 ($1), which came from plain Ubuntu (no pool AMI): a few minutes; output in $log"
  IID="$1" ssm_bash "$(cat scripts/ec2/provision-linux.sh scripts/ec2/provision-pool.sh)" >"$log" 2>&1 ||
    die "provisioning $2 failed; see $log"
  aws ec2 create-tags --resources "$1" --tags Key=Provisioned,Value=yes
  say "provisioned $2 in $((SECONDS - t0))s"
}

ensure() {
  local name="$1" iid t0=$SECONDS
  valid_name "$name"
  iid="$(member_iid "$name")"
  if [ -z "$iid" ]; then
    local plan
    plan="$(prepare)" || exit 1
    iid="$(with_lock bash scripts/ec2/pool.sh __launch "$name" "$plan")" || exit 1
  fi
  IID="$iid" wait_online || die "$name ($iid) did not come online in SSM"
  say "$name ($iid) online after $((SECONDS - t0))s"
  # One provisioning at a time per builder: two streams' first commands can arrive together.
  local plock="${LOCK%.lock}-$name.lock"
  if command -v lockf >/dev/null 2>&1; then
    lockf -k "$plock" bash scripts/ec2/pool.sh __provision "$iid" "$name" >&2
  else
    flock "$plock" bash scripts/ec2/pool.sh __provision "$iid" "$name" >&2
  fi
  echo "$iid"
}

# Seconds since an ISO-8601 time.
age() { python3 -I -c 'import sys, datetime as d; t = d.datetime.fromisoformat(sys.argv[1].replace("Z", "+00:00")); print(int((d.datetime.now(d.timezone.utc) - t).total_seconds()))' "$1"; }
mins() { echo "$(($1 / 60))m"; }

# An instance's last command: "<seconds since it finished> <status>" (0 while one runs), or "- none"
# when none was sent in the last three hours (a command's execution limit). Since it FINISHED: a
# command that ran for two hours and ended a minute ago is a busy builder, not one idle for two
# hours. Every invocation of those three hours is read: SSM does not list them newest first, so the
# first page alone can miss the one still running.
last_command() {
  local since
  since="$(python3 -I -c 'import datetime as d; print((d.datetime.now(d.timezone.utc) - d.timedelta(hours=3)).strftime("%Y-%m-%dT%H:%M:%SZ"))')"
  aws ssm list-command-invocations --instance-id "$1" --details --filters "key=InvokedAfter,value=$since" \
    --query 'CommandInvocations[].[Status,CommandPlugins[0].ResponseFinishDateTime,RequestedDateTime]' --output text 2>/dev/null |
    python3 -I -c '
import sys, datetime as d
rows = [l.rstrip("\n").split("\t") for l in sys.stdin if l.strip()]
if not rows:
    print("- none"); sys.exit()
busy = [r for r in rows if r[0] in ("Pending", "InProgress", "Delayed")]
if busy:
    print("0", busy[0][0]); sys.exit()
def t(r):
    s = r[1] if len(r) > 1 and r[1] not in ("", "None") else r[2]
    return d.datetime.fromisoformat(s.replace("Z", "+00:00"))
last = max(rows, key=t)
print(int((d.datetime.now(d.timezone.utc) - t(last)).total_seconds()), last[0])'
}

status() {
  local total=0 line iid name state type market launched zone price last n=0
  printf '%-22s %-20s %-8s %-12s %-9s %-6s %-22s %s\n' POOL INSTANCE STATE TYPE MARKET UP "LAST COMMAND" '$/HOUR'
  while IFS=$'\t' read -r iid name state type market launched zone _ _ _; do
    [ -n "$iid" ] || continue
    n=$((n + 1))
    if [ "$market" = spot ]; then price="$(spot_price "$type" "$zone")"; else price="$(od_price "$type")"; fi
    # The disk while the instance exists: 100 GB gp3 with 6000 IOPS and 500 MB/s, ~$0.052 an hour.
    price="$(awk -v p="$price" 'BEGIN { printf "%.3f", p + 0.052 + 0.005 }')"
    if [ "$state" = running ] || [ "$state" = pending ]; then total="$(awk -v a="$total" -v b="$price" 'BEGIN { printf "%.3f", a + b }')"; fi
    last="$(last_command "$iid")"
    case "$last" in "- none") last="none" ;; *) last="$(mins "${last%% *}") ago, ${last#* }" ;; esac
    printf '%-22s %-20s %-8s %-12s %-9s %-6s %-22s %s\n' "$name" "$iid" "$state" "$type" "$market" "$(mins "$(age "$launched")")" "$last" "$price"
  done < <(members pending,running,stopping,stopped,shutting-down)
  echo "$n pool builder(s); running now: \$$total an hour (compute, disk and IPv4; at most $MAX run at once)."
}

# What each named pool builder has cost so far: the time since it launched, at its price now
# (compute, and the disk and IPv4 address it holds while it exists).
cost() {
  local name line iid type market launched zone price hourly up
  for name in "$@"; do
    line="$(members pending,running,stopping,stopped,shutting-down | awk -F'\t' -v n="$name" '$2 == n' | head -n 1)"
    [ -n "$line" ] || { echo "$name none"; continue; }
    IFS=$'\t' read -r iid _ _ type market launched zone _ _ _ <<<"$line"
    if [ "$market" = spot ]; then price="$(spot_price "$type" "$zone")"; else price="$(od_price "$type")"; fi
    hourly="$(awk -v p="$price" 'BEGIN { printf "%.3f", p + 0.057 }')"
    up="$(age "$launched")"
    echo "$name $iid $type $market ${up}s \$${hourly}/h \$$(awk -v h="$hourly" -v s="$up" 'BEGIN { printf "%.3f", h * s / 3600 }')"
  done
}

terminate() { # IID... (pool builders only; checked again here)
  local iid name
  for iid in "$@"; do
    name="$(aws ec2 describe-instances --instance-ids "$iid" --query 'Reservations[0].Instances[0].[Tags[?Key==`Project`]|[0].Value,Tags[?Key==`Pool`]|[0].Value,Tags[?Key==`Name`]|[0].Value]' --output text)"
    case "$name" in
      "$PROJECT"$'\t'None$'\t'* | *$'\t'"$SHARED_NAME") die "$iid is not a pool builder ($name); not terminating it" ;;
      "$PROJECT"$'\t'*) ;;
      *) die "$iid is not tagged Project=$PROJECT; not terminating it" ;;
    esac
    aws ec2 terminate-instances --instance-ids "$iid" --query 'TerminatingInstances[0].[InstanceId,CurrentState.Name]' --output text
  done
}

down() {
  local name iids
  for name in "$@"; do
    valid_name "$name"
    iids="$(members pending,running,stopping,stopped | awk -F'\t' -v n="$name" '$2 == n { print $1 }')"
    if [ -z "$iids" ]; then say "no pool builder $name"; continue; fi
    # shellcheck disable=SC2086
    terminate $iids
  done
}

down_all() {
  local iids
  iids="$(members pending,running,stopping,stopped | cut -f1)"
  [ -n "$iids" ] || { say "no pool builders"; return 0; }
  # shellcheck disable=SC2086
  terminate $iids
}

reap() {
  local dry=0
  [ "${1:-}" = --dry-run ] && { dry=1; shift; }
  # Never a short limit for real: a builder is idle for a few seconds between the commands of one
  # job (a gate's run, then its pull), and a reap then would end it mid-job. `down NAME` ends one now.
  [ $dry = 1 ] || [ "${1:-$IDLE}" -ge 10 ] || die "reap ends builders idle for 10 minutes or more; 'down NAME' ends one now"
  [ "${1:-$IDLE}" -le 180 ] || die "reap looks back three hours at most (a command's execution limit)"
  local limit=$((${1:-$IDLE} * 60)) iid name launched last
  while IFS=$'\t' read -r iid name _ _ _ launched _ _ _ _; do
    [ -n "$iid" ] || continue
    last="$(last_command "$iid")"
    case "$last" in
      *InProgress* | *Pending*) continue ;;
      "- none") [ "$(age "$launched")" -ge "$limit" ] || continue ;;
      *) [ "${last%% *}" -ge "$limit" ] || continue ;;
    esac
    if [ $dry = 1 ]; then say "$name ($iid): no command for $((limit / 60)) minutes; would terminate it"; continue; fi
    say "$name ($iid): no command for $((limit / 60)) minutes; terminating"
    terminate "$iid"
  done < <(members running)
}

amis() {
  aws ec2 describe-images --owners self --filters "Name=tag:Project,Values=$PROJECT" "Name=tag:Pool,Values=ami" \
    --query 'reverse(sort_by(Images,&CreationDate))[].[ImageId,State,CreationDate,Name,Public]' --output text
}

prune_amis() {
  local keep="$1" line ami snaps n=0
  while IFS=$'\t' read -r ami _; do
    [ -n "$ami" ] || continue
    n=$((n + 1))
    [ $n -gt "$keep" ] || continue
    snaps="$(aws ec2 describe-images --image-ids "$ami" --query 'Images[0].BlockDeviceMappings[].Ebs.SnapshotId' --output text)"
    say "deregistering the older pool AMI $ami and its snapshot(s) $snaps"
    aws ec2 deregister-image --image-id "$ami" >/dev/null
    for s in $snaps; do aws ec2 delete-snapshot --snapshot-id "$s"; done
  done < <(amis)
}

# The shared builder's corpus, as one tar in the bucket: read there, written nowhere on it.
corpus_from_shared() {
  local shared
  shared="$(aws ec2 describe-instances --filters "Name=tag:Name,Values=$SHARED_NAME" "Name=tag:Project,Values=$PROJECT" \
    "Name=instance-state-name,Values=running" --query 'Reservations[0].Instances[0].InstanceId' --output text)"
  [ -n "$shared" ] && [ "$shared" != None ] || die "the shared builder is not running"
  IID="$shared" ssm_bash "sudo -u builder -H bash -c 'tar -C ~/dibs-fuzz -c corpus | aws s3 cp - s3://$BUCKET/pool/fuzz-corpus.tar --only-show-errors && echo copied'" 600
}

bake() {
  local t0=$SECONDS sha iid name=bake ami img log
  sha="$(git rev-parse HEAD)"
  log="$LOGS/bake-$(date -u +%Y%m%dT%H%M%S).log"
  mkdir -p "$(dirname "$log")"
  say "baking a pool AMI from ${sha:0:8} on a fresh builder; the builds' output goes to $log"
  iid="$(DIBS_POOL_FROM_BASE=1 bash scripts/ec2/pool.sh ensure "$name")"
  local t_ready=$SECONDS
  # The seed: a tree at HEAD whose gates have run, which is every unit clippy, cargo test, the record
  # and the deep runs build; and node_modules. Its verdict is printed, not required: the target is
  # warm whether or not HEAD passes.
  if DIBS_TREE=.seed DIBS_BUILDER="pool:$name" bash scripts/ec2/builder.sh gates --head >>"$log" 2>&1; then
    say "the seed's gates passed ($((SECONDS - t_ready))s)"
  else
    say "the seed's gates did not pass at ${sha:0:8} ($((SECONDS - t_ready))s); the target is warm anyway. See $log"
  fi
  local t1=$SECONDS
  DIBS_TREE=.seed DIBS_BUILDER="pool:$name" bash scripts/ec2/builder.sh run --head \
    "src-tauri/fuzz/run.sh build && bash scripts/ec2/mac-check.sh warm && screenshots/linux-fonts.sh true" >>"$log" 2>&1 ||
    die "the fuzz build, the macOS check's warm-up or the screenshot fonts failed on the bake builder; see $log"
  say "the fuzz build, the macOS check and the screenshot fonts are warm ($((SECONDS - t1))s)"
  IID="$iid" ssm_bash "set -eu
sudo -u builder -H bash -c 'set -eu; mkdir -p ~/dibs-fuzz; if aws s3 ls s3://$BUCKET/pool/fuzz-corpus.tar >/dev/null; then aws s3 cp s3://$BUCKET/pool/fuzz-corpus.tar - --only-show-errors | tar -x -C ~/dibs-fuzz --skip-old-files; fi
  rm -rf ~/work/.seed/tmp-* ~/dibs-fuzz-gate.*; du -sh ~/work/.seed/src-tauri/target ~/work/.seed/node_modules ~/dibs-fuzz/target ~/dibs-fuzz/corpus ~/.cargo ~/.rustup ~/.cache/ms-playwright 2>/dev/null || true'
rm -rf /tmp/dibs-* /tmp/target-budget.* 2>/dev/null || true
cloud-init clean --logs
journalctl --vacuum-time=1s >/dev/null 2>&1 || true
df -h / | tail -n 1
sync; sleep 2; sync" 900 >>"$log" 2>&1 || die "cleaning the bake builder failed; see $log"
  img="dibs-pool-$(date -u +%Y%m%d-%H%M)-${sha:0:8}"
  # --no-reboot after the sync above: a reboot of a one-time spot instance is allowed, but nothing on
  # it is writing now, and the ext4 journal makes the snapshot crash-consistent at worst.
  ami="$(aws ec2 create-image --instance-id "$iid" --name "$img" --no-reboot \
    --description "Dibs pool builder: Ubuntu 24.04, provision-linux.sh, a warm target at $sha" \
    --tag-specifications \
      "ResourceType=image,Tags=[{Key=Name,Value=$img},{Key=Project,Value=$PROJECT},{Key=Pool,Value=ami},{Key=Commit,Value=$sha}]" \
      "ResourceType=snapshot,Tags=[{Key=Name,Value=$img},{Key=Project,Value=$PROJECT},{Key=Pool,Value=ami}]" \
    --query ImageId --output text)"
  say "imaging $iid as $ami ($img)"
  local state=""
  for _ in $(seq 1 240); do
    state="$(aws ec2 describe-images --image-ids "$ami" --query 'Images[0].State' --output text)"
    case "$state" in available | failed | error | invalid) break ;; esac
    sleep 15
  done
  [ "$state" = available ] || die "the image $ami is $state"
  terminate "$iid" >/dev/null
  [ "$(aws ec2 describe-images --image-ids "$ami" --query 'Images[0].Public' --output text)" = False ] || die "$ami is public"
  prune_amis "$KEEP_AMIS"
  say "baked $ami from ${sha:0:8} in $((SECONDS - t0))s (builder ready $((t_ready - t0))s, the warm builds after it); the bake builder is terminated"
}

case "${1:-}" in
  up) shift; [ $# -eq 1 ] || die "usage: $0 up NAME"; iid="$(ensure "$1")"; echo "online: $1 $iid" ;;
  ensure) shift; [ $# -eq 1 ] || die "usage: $0 ensure NAME"; ensure "$1" ;;
  iid) shift; valid_name "${1:-}"; iid="$(member_iid "$1")"; [ -n "$iid" ] || exit 1; echo "$iid" ;;
  status) status ;;
  down) shift; [ $# -gt 0 ] || die "usage: $0 down NAME..."; down "$@" ;;
  down-all) down_all ;;
  reap) shift; reap "$@" ;;
  bake) bake ;;
  amis) amis ;;
  cost) shift; [ $# -gt 0 ] || die "usage: $0 cost NAME..."; cost "$@" ;;
  corpus-from-shared) corpus_from_shared ;;
  __launch) shift; launch "$1" "$2" ;;
  __provision) shift; provision_if_base "$1" "$2" ;;
  *) sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
