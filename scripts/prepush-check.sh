#!/usr/bin/env bash
# scripts/prepush-check.sh [REV [BASE]]: what has to be true of a commit before it is pushed here.
# This repository is public, so everything pushed to it is published: every file of the commit,
# and every commit since the last push, with its author and its message.
#
#   scripts/prepush-check.sh              HEAD, and the commits since origin/main (all of HEAD's
#                                         history when there is no origin/main)
#   scripts/prepush-check.sh v0.5.4       that commit, and the commits since origin/main
#   scripts/prepush-check.sh REV BASE     REV, and the commits in BASE..REV
#
# The tree checked is REV's own tracked files, written out from git into a scratch folder, never
# the working tree: what is pushed is the commit, and an untracked or ignored file is not in it.
# The checks, in order:
#   1. gitleaks, for secrets (scripts/oss/scan.sh, with .gitleaks.toml's allowances);
#   2. the identity scan: the maker's name, work account and mail, the employer's tenant, tools and
#      hosts, a real home folder, the maintainer's AWS values (scripts/oss/scan.mjs). Its rules
#      are private (scan.mjs says where they are), and without them this check cannot run;
#   3. check-name: no former product name (scripts/check-name.mjs), over every file;
#   4. licences: the inventory matches the lock files and every shipped licence can ship
#      (scripts/oss/licences.mjs --check);
#   5. no agents' folder tracked: nothing under .claude/ or .superpowers/ at any depth, and no
#      release/ at the top (a release's artefacts and gate stamps). .gitignore keeps them out of
#      `git add`; this is for the forced add that gets past it;
#   6. no symlinks: a link in a published tree points into somebody's disk, and the scans never
#      follow one;
#   7. no file over 10 MB, the largest the identity scan reads (scan.mjs's MAX_BYTES);
#   8. the commits: each one in the range is authored and committed as the public identity,
#      PUBLIC_IDENTITY below, so no personal or work address is published in the history; and each
#      message passes the identity scan, but for private-path (a message may name an ignored folder);
#   9. check-dashes: no em dash, and no en dash used as one, in any text file
#      (scripts/check-dashes.mjs; ruling R4, its one exception the shipped migrations' SQL).
#
# Every check runs, whatever an earlier one found, so one run lists everything. Exit 0 when all
# nine pass, 1 on any finding, 2 when there is none but a check could not run (gitleaks missing,
# the identity rules absent, REV not a commit). The scanners' reports are kept, and named at the end.
#
# Bash 3.2 (the Mac's).
set -uo pipefail
cd "$(dirname "$0")/.." || exit 2

PUBLIC_IDENTITY='ao <1898708+ao@users.noreply.github.com>'
MAX_BYTES=10000000

REV="${1:-HEAD}"
BASE="${2:-}"
[ $# -le 2 ] || { sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
sha="$(git rev-parse -q --verify "$REV^{commit}")" || { echo "prepush-check: '$REV' is not a commit" >&2; exit 2; }
if [ -z "$BASE" ] && git rev-parse -q --verify origin/main >/dev/null; then BASE=origin/main; fi
if [ -n "$BASE" ]; then
  git rev-parse -q --verify "$BASE^{commit}" >/dev/null || { echo "prepush-check: '$BASE' is not a commit" >&2; exit 2; }
  range="$BASE..$sha"
else
  range="$sha"
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/dibs-prepush.XXXXXX")"
tree="$work/tree"
reports="$work/reports"
mkdir -p "$tree" "$reports" "$work/commits"
trap 'rm -rf "$tree" "$work/commits" "$work/index"' EXIT
# The commit's files exactly: read into an index of our own and written out from it, so neither the
# working tree, nor this checkout's index, nor `export-ignore` decides what is checked.
GIT_INDEX_FILE="$work/index" git read-tree "$sha" &&
  GIT_INDEX_FILE="$work/index" git checkout-index -a --prefix="$tree/" ||
  { echo "prepush-check: could not write out $sha" >&2; exit 2; }

findings=0
incomplete=0
step() { # NUMBER NAME STATUS: 0 ok, 1 a finding, anything else could not run
  case "$3" in
    0) printf '== %s. %s: ok\n' "$1" "$2" ;;
    1) printf '== %s. %s: FINDINGS\n' "$1" "$2"; findings=1 ;;
    *) printf '== %s. %s: COULD NOT RUN (exit %s)\n' "$1" "$2" "$3"; incomplete=1 ;;
  esac
}

echo "prepush-check: $(git log -1 --format='%h %s' "$sha"), commits $range"

# 1 and 2: scan.sh runs gitleaks, then the identity scan, and prints a verdict line for each, which
# is read here; no verdict line (scan.sh stopped before it: gitleaks missing) is a check not run.
scan="$(bash scripts/oss/scan.sh "$tree" "$reports" 2>&1)"
printf '%s\n' "$scan"
secrets=0 identity=0
case "$scan" in *"scan.sh: gitleaks: no secrets"*) ;; *"scan.sh: gitleaks: FINDINGS"*) secrets=1 ;; *) secrets=2 ;; esac
case "$scan" in *"scan.sh: identity: no findings"*) ;; *"scan.sh: identity: FINDINGS"*) identity=1 ;; *) identity=2 ;; esac
step 1 "gitleaks" "$secrets"
step 2 "identity scan" "$identity"

rc=0; node scripts/check-name.mjs "$tree" || rc=$?
step 3 "check-name" "$rc"

rc=0; node scripts/oss/licences.mjs --check "$tree" || rc=$?
step 4 "licences" "$rc"

listed="$(git ls-tree -r -z --full-tree "$sha" | tr '\0' '\n')" || listed=""
rc=0
folders="$(printf '%s\n' "$listed" | cut -f2- | grep -E '(^|/)\.(claude|superpowers)(/|$)|^release/' | head -n 20)"
[ -z "$folders" ] || { printf '%s\n' "$folders" | sed 's/^/  tracked: /'; rc=1; }
step 5 "no .claude/, .superpowers/ or release/ tracked" "$rc"

rc=0
links="$(printf '%s\n' "$listed" | awk -F'\t' '$1 ~ /^120000 / { print $2 }' | head -n 20)"
[ -z "$links" ] || { printf '%s\n' "$links" | sed 's/^/  symlink: /'; rc=1; }
step 6 "no symlinks" "$rc"

rc=0
large="$(git ls-tree -r -l -z --full-tree "$sha" | tr '\0' '\n' | awk -v max="$MAX_BYTES" -F'\t' '{ split($1, f, " +"); if (f[2] == "blob" && f[4] + 0 > max) print f[4] " bytes: " $2 }')"
[ -z "$large" ] || { printf '%s\n' "$large" | sed 's/^/  /'; rc=1; }
step 7 "no file over 10 MB" "$rc"

arc=0
others="$(git log --format="%h%x09%an <%ae>%x09%cn <%ce>" "$range" |
  awk -F'\t' -v id="$PUBLIC_IDENTITY" '$2 != id || $3 != id { print $1 }')"
if [ -n "$others" ]; then
  for c in $others; do echo "  $c is not authored and committed as $PUBLIC_IDENTITY"; done
  arc=1
fi
for c in $(git rev-list "$range"); do git log -1 --format=%B "$c" >"$work/commits/$c.txt"; done
mrc=0
node scripts/oss/scan.mjs --except private-path "$work/commits" "$reports/commits.json" >"$work/messages.txt" 2>&1 || mrc=$?
[ "$mrc" = 0 ] || sed -e 's/^/  /' "$work/messages.txt"
# A finding either way is a finding; otherwise the scan's own status, which is 2 when it could not run.
if [ "$arc" = 1 ] || [ "$mrc" = 1 ]; then rc=1; else rc="$mrc"; fi
step 8 "every commit is the public identity's, and its message passes the identity scan" "$rc"

rc=0; node scripts/check-dashes.mjs "$tree" || rc=$?
step 9 "check-dashes" "$rc"

echo "prepush-check: reports in $reports"
if [ "$findings" = 1 ]; then echo "prepush-check: NOT clean; do not push." >&2; exit 1; fi
if [ "$incomplete" = 1 ]; then echo "prepush-check: a check could not run; do not push until it can." >&2; exit 2; fi
echo "prepush-check: clean. $sha may be pushed."
