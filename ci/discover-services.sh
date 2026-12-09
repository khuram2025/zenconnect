#!/usr/bin/env bash
# Print a JSON array of the services and client apps CI should check, e.g.
# ["ai-gateway","web-admin","clients/chrome-extension"].
#   ci/discover-services.sh            every service under services/ and every app under clients/
#   ci/discover-services.sh <base-sha> only those changed since <base-sha>; all of them when
#                                      the shared CI scripts or workflow (ci/, ci.yml) changed
# A service is any directory services/<name>/ that holds at least one tracked file (listed by
# name); a client app is any directory clients/<name>/ (listed as clients/<name>).
set -euo pipefail
cd "$(dirname "$0")/.."

all=$( { git ls-files services | awk -F/ 'NF > 2 { print $2 }'; git ls-files clients | awk -F/ 'NF > 2 { print "clients/" $2 }'; } | sort -u)
base=${1:-}

if [ -z "$base" ] || ! git cat-file -e "$base^{commit}" 2>/dev/null; then
  selected=$all
else
  changed=$(git diff --name-only "$base"...HEAD)
  if grep -qE '^(ci/|\.github/workflows/ci\.yml$)' <<<"$changed"; then
    selected=$all
  else
    selected=$(awk -F/ '$1 == "services" && NF > 2 { print $2 } $1 == "clients" && NF > 2 { print "clients/" $2 }' <<<"$changed" | sort -u | grep -Fxf <(printf '%s\n' "$all") || true)
  fi
fi

printf '%s\n' "$selected" | jq -R . | jq -cs 'map(select(length > 0))'
