# scripts/ec2/lib.sh: sourced by scripts/ec2/builder.sh and scripts/ec2/pool.sh, from the repository
# root: the AWS profile and region, the private bucket, and running a script on a builder through SSM.
# Bash 3.2 (the Mac's).

# The profile is the maintainer's, and private: DIBS_EC2_PROFILE, from the environment or from the
# maintainer env file (scripts/maintainer-paths.sh). There is no default. The old default named an
# account whose VPC Block Public Access kept the builders from SSM after 2026-11-21, and a default
# that names somebody's account is a value this public repository must not hold. DIBS_EC2_ACCOUNT,
# when set, is the account that profile has to be: a profile that resolves to another account is
# refused before anything is launched in it.
. scripts/maintainer-paths.sh
dibs_maintainer_need DIBS_EC2_PROFILE "scripts/ec2" || exit 1
# Not `${AWS_REGION:-...}`: a shell may export AWS_REGION for other work, and the hosts, the bucket
# and the role are all in one region, us-east-1 unless DIBS_EC2_REGION says otherwise.
export AWS_PROFILE="$DIBS_EC2_PROFILE" AWS_REGION="${DIBS_EC2_REGION:-us-east-1}"
export AWS_PAGER=""

account() { aws sts get-caller-identity --query Account --output text; }
# Exported, so a script this one runs (builder.sh runs pool.sh) does not ask STS again, nor check
# the account again.
if [ -z "${DIBS_EC2_BUCKET:-}" ]; then
  DIBS_EC2_ACCOUNT_SEEN="$(account)" ||
    { echo "scripts/ec2: STS could not say which account the profile $AWS_PROFILE is (signed out?)" >&2; exit 1; }
  if [ -n "${DIBS_EC2_ACCOUNT:-}" ] && [ "$DIBS_EC2_ACCOUNT_SEEN" != "$DIBS_EC2_ACCOUNT" ]; then
    echo "scripts/ec2: the profile $AWS_PROFILE is account $DIBS_EC2_ACCOUNT_SEEN, not DIBS_EC2_ACCOUNT ($DIBS_EC2_ACCOUNT); nothing was launched" >&2
    exit 1
  fi
  DIBS_EC2_BUCKET="dibs-build-$DIBS_EC2_ACCOUNT_SEEN-use1"
fi
export DIBS_EC2_BUCKET
BUCKET="$DIBS_EC2_BUCKET"

# The state of instance $1: pending, running, shutting-down, terminated, stopping, stopped; or
# `unknown` when EC2 could not be asked.
instance_state() {
  aws ec2 describe-instances --instance-ids "$1" \
    --query 'Reservations[0].Instances[0].State.Name' --output text 2>/dev/null || echo unknown
}

# Run a bash script on the host $IID as root. It goes inline as base64, so it works before
# the AWS CLI is installed there. Waits for it, prints its stdout and stderr, and returns its status:
# 0 when SSM says Success, 75 when the instance stopped running while it waited (a spot
# interruption, the idle watchdog, or a person), and 1 otherwise.
ssm_bash() {
  local script="$1" timeout="${2:-10800}" params cmd status polls=0 state
  params="$(python3 -I -c '
import base64, json, sys
s = base64.b64encode(sys.stdin.buffer.read()).decode()
# A file of its own per command: concurrent runs (several agents share the host) used to
# share one name, and bash reads a script as it runs it, so an overwrite mid-run made a
# finished run read a fragment of a different run script (exit 127) and could start the wrong tree.
print(json.dumps({"commands": ["f=$(mktemp /tmp/dibs-ssm.XXXXXX) && echo " + s + " | base64 -d > $f && bash $f; rc=$?; rm -f $f; exit $rc"],
                  "executionTimeout": [sys.argv[1]]}))' "$timeout" <<<"$script")"
  cmd="$(aws ssm send-command --instance-ids "$IID" --document-name AWS-RunShellScript \
    --parameters "$params" --timeout-seconds 600 \
    --output-s3-bucket-name "$BUCKET" --output-s3-key-prefix ssm \
    --query Command.CommandId --output text)"
  echo "==> ssm $cmd on $IID" >&2
  while :; do
    status="$(aws ssm get-command-invocation --command-id "$cmd" --instance-id "$IID" \
      --query Status --output text 2>/dev/null || echo Pending)"
    case "$status" in Pending|InProgress|Delayed) ;; *) break ;; esac
    # Once a minute, whether the host is still there: SSM goes on saying InProgress for an instance
    # that has gone, until the command's execution timeout (three hours), and a spot instance can go.
    polls=$((polls + 1))
    if [ $((polls % 6)) -eq 0 ]; then
      state="$(instance_state "$IID")"
      case "$state" in pending|running|unknown) ;; *)
        echo "==> the builder $IID is $state; its command $cmd cannot finish" >&2
        return 75
        ;;
      esac
    fi
    sleep 10
  done
  local base="s3://$BUCKET/ssm/$cmd/$IID/awsrunShellScript/0.awsrunShellScript"
  aws s3 cp "$base/stdout" - 2>/dev/null || true
  # stdout to our stderr FIRST, then the CLI's own errors to /dev/null: the other order sent the
  # remote stderr to /dev/null with them, so a run's warnings and seed lines were lost.
  aws s3 cp "$base/stderr" - >&2 2>/dev/null || true
  echo "==> $status" >&2
  [ "$status" = Success ]
}

# Wait until SSM can reach $IID: up to ten minutes, and no longer once the instance has gone.
wait_online() {
  local state
  # Every 5 s rather than 10: a pool builder's start is measured by when this returns.
  for _ in $(seq 1 120); do
    [ "$(aws ssm describe-instance-information --filters "Key=InstanceIds,Values=$IID" \
      --query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null)" = Online ] && return 0
    state="$(instance_state "$IID")"
    case "$state" in pending|running|unknown) ;; *) echo "the host $IID is $state" >&2; return 1 ;; esac
    sleep 5
  done
  echo "the host did not come online in SSM" >&2; return 1
}
