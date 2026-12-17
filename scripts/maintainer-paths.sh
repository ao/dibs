# scripts/maintainer-paths.sh: the maintainer's private values, read from a file outside this
# repository. Sourced (bash 3.2) by scripts/ec2/lib.sh, scripts/target-budget.sh and
# scripts/release-gate.sh.
#
# This repository is public, so the values that are the maintainer's alone are not written in it:
# the AWS profile and account the EC2 builders live in (scripts/ec2/), and the folders the
# maintainer's own Macs keep their shared build state and main checkout in. They are in an env file,
# $DIBS_MAINTAINER_ENV, by default $HOME/src/dibs-spec/app-ops/maintainer.env: the maintainer's
# private spec repository, checked out beside this one. Nobody else has it, and nobody else needs it
# to build, test or send a change (CONTRIBUTING.md).
#
# The file is `KEY=value` lines and `#` comments. It is read, never run: a value may say $HOME or
# ${HOME}, and quotes around a whole value are dropped, but nothing else in it is expanded. A
# variable the environment already sets to something wins over the file, as the environment always
# has here.
#
# With no file, nothing is set and nothing is said: the folders fall back to
# ${XDG_CACHE_HOME:-~/.cache}/dibs (target-budget.sh and release-gate.sh say how), which is what a
# contributor's machine and an EC2 builder want. A script that needs a value with no fallback asks
# `dibs_maintainer_need NAME WHO`, which refuses, naming the variable and the file. A file that
# DIBS_MAINTAINER_ENV names and that is not there is refused at once: that is a mistake, never a
# contributor's machine.

DIBS_MAINTAINER_ENV_FILE="${DIBS_MAINTAINER_ENV:-$HOME/src/dibs-spec/app-ops/maintainer.env}"

# Read the file into the environment, under the rules above. Returns 1 when it cannot.
dibs_maintainer_load() {
  local file="$DIBS_MAINTAINER_ENV_FILE" line key val n=0
  if [ ! -f "$file" ]; then
    [ -z "${DIBS_MAINTAINER_ENV:-}" ] && return 0
    echo "maintainer-paths: DIBS_MAINTAINER_ENV names $file, which is not a file" >&2
    return 1
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    case "$line" in '' | '#'*) continue ;; esac
    key="${line%%=*}"
    case "$key" in
      "$line" | '' | [0-9]* | *[!A-Za-z0-9_]*)
        echo "maintainer-paths: $file line $n is not KEY=value" >&2
        return 1
        ;;
    esac
    val="${line#*=}"
    case "$val" in
      \"*\") val="${val#\"}"; val="${val%\"}" ;;
      \'*\') val="${val#\'}"; val="${val%\'}" ;;
    esac
    val="${val//\$\{HOME\}/$HOME}"
    val="${val//\$HOME/$HOME}"
    # The key is letters, digits and `_` (checked above), so this eval names a variable and nothing else.
    eval "[ -n \"\${$key:-}\" ]" || export "$key=$val"
  done <"$file"
  return 0
}

# `dibs_maintainer_need NAME WHO`: 0 when NAME is set; otherwise says what is missing and where it
# is looked for, as WHO, and returns 1.
dibs_maintainer_need() {
  eval "[ -n \"\${$1:-}\" ]" && return 0
  local where="$DIBS_MAINTAINER_ENV_FILE"
  [ -f "$where" ] || where="$where, which does not exist here"
  echo "$2: needs $1, one of the maintainer's private values, which this public repository does not hold." >&2
  echo "$2: set it in the environment, or in the maintainer env file ($where; DIBS_MAINTAINER_ENV names another)." >&2
  return 1
}

dibs_maintainer_load || return 1 2>/dev/null || exit 1
