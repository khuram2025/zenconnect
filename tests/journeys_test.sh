#!/usr/bin/env bash
# ZenConnect acceptance journeys (build plan P7-01): runs the checks that prove the 12 journeys of the demo
# acceptance script on this appliance, one test script at a time, and writes a journey report.
#   tests/journeys_test.sh             every journey
#   tests/journeys_test.sh 1 9 10      selected journeys
#   tests/journeys_test.sh --lint      only checks tests/journeys/journeys.json against the test scripts (CI)
# The map is tests/journeys/journeys.json: each journey lists script:check pairs ("stack"), browser tests (run
# by CI), what needs an outside account ("outside") and what is not automated yet ("gaps"). A journey passes
# here when all its stack checks pass: in sandbox form, with mock business systems and synthetic data.
# Scripts listed under "sudo" need a sudo ticket (run from a terminal, or `sudo -v` first); without one they
# are reported as not run. The report goes to $JOURNEY_OUT/report.md (default /tmp/zen_journeys.<time>), the
# log of each script next to it. Run as the stack's owner (docker access); never two at once.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
MAP="$ROOT/tests/journeys/journeys.json"
E2E="$ROOT/services/web-admin/e2e"
command -v jq >/dev/null || { echo "jq is needed"; exit 2; }

script_of() { [ "$1" = demo ] && echo "$ROOT/tests/demo_test.sh" || echo "$ROOT/tests/${1}_test.sh"; }
checks_of() {  # script name -> the names in its ALL=( ... ) list, one per line
  awk '/^ALL=\(/ { on = 1; sub(/^ALL=\(/, "") } on { line = $0; end = sub(/\).*$/, "", line); print line; if (end) exit }' "$(script_of "$1")" |
    tr ' ' '\n' | sed '/^$/d'
}

lint() {
  local bad=0 item s c b
  jq -e '.journeys | length == 12 and ([.[].no] == [range(1; 13)])' "$MAP" >/dev/null || { echo "journeys.json must list journeys 1 to 12 in order"; bad=1; }
  while read -r item; do
    s=${item%%:*}; c=${item#*:}
    [ -f "$(script_of "$s")" ] || { echo "journey check $item: no script $(script_of "$s")"; bad=1; continue; }
    checks_of "$s" | grep -qx "$c" || { echo "journey check $item: $s has no check '$c'"; bad=1; }
  done < <(jq -r '.journeys[].stack[]' "$MAP" | sort -u)
  while read -r b; do
    [ -f "$E2E/$b.e2e.ts" ] || { echo "browser test $b: no $E2E/$b.e2e.ts"; bad=1; }
    grep -Fxq "npx tsx e2e/$b.e2e.ts" "$ROOT/services/web-admin/ci.sh" || {
      echo "browser test $b: missing from web-admin/ci.sh as a standalone test"; bad=1
    }
  done < <(jq -r '.journeys[].browser[]' "$MAP" | sort -u)
  while read -r s; do
    local want; want=$(jq -r --arg s "$s" '.runs[$s]' "$MAP")
    for c in $want; do checks_of "$s" | grep -qx "$c" || { echo "runs.$s: no check '$c'"; bad=1; }; done
    while read -r item; do
      [[ " $want " == *" ${item#*:} "* ]] || { echo "journey check $item is not in runs.$s ($want)"; bad=1; }
    done < <(jq -r --arg s "$s" '.journeys[].stack[] | select(startswith($s + ":"))' "$MAP" | sort -u)
  done < <(jq -r '.runs | keys[]' "$MAP")
  [ $bad = 0 ] && echo "journeys.json: 12 journeys, $(jq '[.journeys[].stack[]] | unique | length' "$MAP") stack checks, $(jq '[.journeys[].browser[]] | unique | length' "$MAP") browser tests: ok"
  return $bad
}

if [ "${1:-}" = --lint ]; then lint; exit $?; fi
lint >/dev/null || { lint; exit 2; }
if pgrep -f '_test\.sh' | grep -vq "^$$\$"; then
  others=$(pgrep -af '_test\.sh' | grep -v "^$$ " | grep -v journeys_test)
  [ -n "$others" ] && { echo "another test is running:"; echo "$others"; exit 2; }
fi

SEL=("$@"); [ ${#SEL[@]} -eq 0 ] && SEL=($(seq 1 12))
declare -A selected=()
for n in "${SEL[@]}"; do
  [[ "$n" =~ ^([1-9]|1[0-2])$ ]] || { echo "Select journeys 1 to 12" >&2; exit 2; }
  [[ -z ${selected[$n]:-} ]] || { echo "Duplicate journey $n" >&2; exit 2; }
  selected[$n]=1
done
SELJSON=$(printf '%s\n' "${SEL[@]}" | jq -sc 'map(tonumber)')
OUT=${JOURNEY_OUT:-/tmp/zen_journeys.$(date -u +%Y%m%dT%H%M%SZ)}
mkdir -p "$OUT"
SCRIPTS=$(jq -r --argjson sel "$SELJSON" '[.journeys[] | select(.no as $n | $sel | index($n)) | .stack[] | split(":")[0]] | unique | .[]' "$MAP")
HAVE_SUDO=0; sudo -n true 2>/dev/null && HAVE_SUDO=1

declare -A RESULT=()   # script:check -> PASS | FAIL | not run (...)
for s in $SCRIPTS; do
  if jq -e --arg s "$s" '.sudo | index($s)' "$MAP" >/dev/null && [ $HAVE_SUDO = 0 ]; then
    for c in $(checks_of "$s"); do RESULT[$s:$c]="not run (needs sudo)"; done
    echo "== $s: not run (needs sudo)"
    continue
  fi
  args=$(jq -r --arg s "$s" '.runs[$s] // ""' "$MAP")
  echo "== $s ${args:-(all checks)}"
  t0=$(date +%s)
  # shellcheck disable=SC2086
  bash "$(script_of "$s")" $args < /dev/null > "$OUT/$s.log" 2>&1
  rc=$?
  echo "   exit $rc in $(( $(date +%s) - t0 )) s; $(grep -c '^PASS (' "$OUT/$s.log") pass, $(grep -c '^FAIL (' "$OUT/$s.log") fail"
  for c in $(checks_of "$s"); do
    if grep -q "^FAIL ($c)" "$OUT/$s.log"; then RESULT[$s:$c]="FAIL: $s reported a failed check"
    elif [ "$rc" -ne 0 ] && ! grep -q '^FAIL (' "$OUT/$s.log"; then RESULT[$s:$c]="FAIL: $s exited $rc without a check result explaining it"
    elif grep -q "^PASS ($c)" "$OUT/$s.log"; then RESULT[$s:$c]=PASS
    else RESULT[$s:$c]="not run (see $s.log)"; fi
  done
done

REPORT="$OUT/report.md"
{
  echo "# Acceptance journeys on $(hostname), $(date -u '+%Y-%m-%d %H:%M UTC')"
  echo
  echo "Commit $(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown). Sandbox form: mock business systems, synthetic data."
  echo
  echo "| No. | Journey | Gate | Result | Stack checks | Outside the appliance / not automated |"
  echo "|---|---|---|---|---|---|"
} > "$REPORT"
NPASS=0; NFAIL=0; NOTRUN=0
for n in "${SEL[@]}"; do
  j=$(jq -c --argjson n "$n" '.journeys[] | select(.no == $n)' "$MAP")
  [ -n "$j" ] || continue
  ok=0; bad=0; miss=0; lines=()
  while read -r item; do
    r=${RESULT[$item]:-not run}
    case $r in PASS) ok=$((ok + 1)) ;; FAIL*) bad=$((bad + 1)); lines+=("$item $r") ;; *) miss=$((miss + 1)); lines+=("$item $r") ;; esac
  done < <(jq -r '.stack[]' <<<"$j")
  total=$(jq '.stack | length' <<<"$j")
  gaps=$(jq '.gaps | length' <<<"$j")
  if [ $bad -gt 0 ]; then verdict="FAIL"; NFAIL=$((NFAIL + 1))
  elif [ $miss -gt 0 ]; then verdict="not run"; NOTRUN=$((NOTRUN + 1))
  elif [ "$gaps" -gt 0 ]; then verdict="pass, with gaps"; NPASS=$((NPASS + 1))
  else verdict="pass (sandbox)"; NPASS=$((NPASS + 1)); fi
  ext=$(jq -r '[(.outside[] | "outside: " + .), (.gaps[] | "gap: " + .)] | join("; ")' <<<"$j")
  echo "| $n | $(jq -r .name <<<"$j") | $(jq -r .gate <<<"$j") | $verdict | $ok/$total | ${ext:-none} |" >> "$REPORT"
  printf 'journey %2s %-26s %-16s %s/%s checks\n' "$n" "$(jq -r .name <<<"$j")" "$verdict" "$ok" "$total"
  for l in "${lines[@]}"; do echo "     $l"; done
  [ ${#lines[@]} -gt 0 ] && { echo; echo "Journey $n: $(printf '%s; ' "${lines[@]}")"; } >> "$OUT/details.md"
done
{
  echo
  echo "Journeys passing: $NPASS, failing: $NFAIL, not run: $NOTRUN (of ${#SEL[@]}). Browser tests for each journey run in CI (services/web-admin/e2e)."
  [ -f "$OUT/details.md" ] && { echo; echo "## Details"; cat "$OUT/details.md"; }
} >> "$REPORT"
echo
echo "report: $REPORT"
echo "RESULT: $NPASS pass, $NFAIL fail, $NOTRUN not run"
[ $NFAIL = 0 ] && [ $NOTRUN = 0 ] && [ "$NPASS" -eq "${#SEL[@]}" ]
