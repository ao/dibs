#!/bin/bash
# scan.sh <dir> <report-dir>: the scan of a tree about to be published, extracted into <dir>
# (scripts/prepush-check.sh extracts the commit being pushed): gitleaks for secrets, then scan.mjs
# for the maker's identity. Exit 0 only when both come back empty; 1 on any finding; 2 when gitleaks
# is missing or too old, or scan.mjs cannot find its private rules.
#
# `gitleaks dir` over the extracted tree, never `git archive … | gitleaks stdin`: on this tree, which
# holds dozens of deliberately fake keys, the stdin form reported "no leaks found" (measured
# 2026-11-04): it was not reading what it was given. gitleaks runs from inside <dir>, so the paths
# it reports, and the paths .gitleaks.toml's allowances are anchored to, are the tree's own.
# --redact keeps any secret out of the report.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
config="$here/../../.gitleaks.toml"
[ $# -eq 2 ] || { echo "usage: scan.sh <dir> <report-dir>" >&2; exit 2; }
dir="$(cd "$1" && pwd -P)"
mkdir -p "$2"; reports="$(cd "$2" && pwd -P)"

if ! version="$(gitleaks version 2>/dev/null)"; then
  echo "scan.sh: gitleaks is not installed: brew install gitleaks (8.30 or later)" >&2; exit 2
fi
version="${version#v}"
major="${version%%.*}"; rest="${version#*.}"; minor="${rest%%.*}"
if ! [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]] || [ "$major" -lt 8 ] || { [ "$major" -eq 8 ] && [ "$minor" -lt 30 ]; }; then
  echo "scan.sh: gitleaks $version is older than 8.30: brew install gitleaks" >&2; exit 2
fi

secrets=0
( cd "$dir" && gitleaks dir . --config "$config" --redact --no-banner --report-format json \
    --report-path "$reports/gitleaks.json" --exit-code 1 ) || secrets=$?
identity=0
node "$here/scan.mjs" "$dir" "$reports/identity.json" || identity=$?

# One verdict line per scanner, whatever the other did: scripts/prepush-check.sh reads them.
verdict() { case "$1" in 0) echo "$2" ;; 1) echo "FINDINGS, see $3" ;; *) echo "COULD NOT RUN (exit $1)" ;; esac; }
echo "scan.sh: gitleaks: $(verdict "$secrets" "no secrets" "$reports/gitleaks.json")"
echo "scan.sh: identity: $(verdict "$identity" "no findings" "$reports/identity.json")"
if [ "$secrets" -gt 1 ] || [ "$identity" -gt 1 ]; then
  echo "scan.sh: a scanner failed to run (gitleaks $secrets, identity $identity)" >&2; exit 2
fi
if [ "$secrets" -ne 0 ] || [ "$identity" -ne 0 ]; then
  echo "scan.sh: NOT clean" >&2
  exit 1
fi
echo "scan.sh: clean. Look at every binary listed in $reports/identity.json."
