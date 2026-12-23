#!/usr/bin/env bash
# The nightly test run: tests/nightly.list says which suites run, on which runner, and why some do not.
#   ci/nightly.sh check                      every tests/*_test.sh is listed once, every entry makes sense
#   ci/nightly.sh shards [suite ...]         the shards to start, as a JSON list (all, or those of the suites)
#   ci/nightly.sh run <shard> [suite ...]    run a shard's suites on a started stack; the checks and results in ./nightly
#                                            (through ci/safe-output.sh: the full output is not kept)
#   ci/nightly.sh summary <dir> [suite ...]  one table from all shards' results (Markdown); exit 1 when a proven
#                                            suite failed or did not run
set -euo pipefail
cd "$(dirname "$0")/.."
LIST=${NIGHTLY_LIST:-tests/nightly.list}
OUT=${NIGHTLY_OUT:-nightly}

# suite<TAB>shard<TAB>state<TAB>minutes<TAB>rest; "none" for an empty field, so that read keeps the columns
entries() {
  awk -F'|' '!/^[[:space:]]*(#|$)/ {
    for (i = 1; i <= 5; i++) { v = $i; gsub(/^[ \t]+|[ \t\r]+$/, "", v); printf "%s%s", (v == "" ? "none" : v), (i < 5 ? "\t" : "\n") }
  }' "$LIST"
}

# entries that run, limited to the named suites when there are any
wanted() {
  entries | awk -F'\t' -v only=" $* " '$2 != "-" && (only ~ /^ *$/ || index(only, " " $1 " "))'
}

check() {
  local bad=0 suite shard state minutes rest f n=0 out=0
  while IFS=$'\t' read -r suite shard state minutes rest; do
    [ -f "tests/${suite}_test.sh" ] || { echo "$LIST: tests/${suite}_test.sh does not exist"; bad=1; }
    if [ "$shard" = - ]; then
      out=$((out + 1))
      [ "$rest" != none ] || { echo "$LIST: $suite is left out without a reason"; bad=1; }
      continue
    fi
    n=$((n + 1))
    [[ "$shard" =~ ^[a-z][a-z0-9]*$ ]] || { echo "$LIST: $suite: shard '$shard'"; bad=1; }
    [[ "$state" =~ ^(proven|trial)$ ]] || { echo "$LIST: $suite: state '$state' is not proven or trial"; bad=1; }
    [[ "$minutes" =~ ^[1-9][0-9]*$ ]] || { echo "$LIST: $suite: minutes '$minutes'"; bad=1; }
  done < <(entries)
  while read -r f; do echo "$LIST: $f is listed twice"; bad=1; done < <(entries | cut -f1 | sort | uniq -d)
  for f in tests/*_test.sh; do
    suite=$(basename "$f" _test.sh)
    entries | cut -f1 | grep -qxF -- "$suite" || { echo "$f is not in $LIST: give it a shard, or a reason to stay out"; bad=1; }
  done
  [ "$bad" = 0 ] && echo "nightly: $n suites in $(wanted | cut -f2 | sort -u | wc -l | tr -d ' ') shards, $out left out with a reason"
  return "$bad"
}

shards() {
  local s
  for s in "$@"; do
    [ -n "$(wanted "$s")" ] || { echo "no such suite in the nightly run: $s" >&2; return 1; }
  done
  wanted "$@" | cut -f2 | awk '!seen[$0]++ { printf "%s\"%s\"", (n++ ? "," : "["), $0 } END { print (n ? "]" : "[]") }'
}

run() {
  local only=$1 suite shard state minutes rest start rc checks passed failed raw
  shift
  mkdir -p "$OUT"
  raw=$(mktemp)
  : > "$OUT/results-$only.tsv"
  # the list comes in on descriptor 3: the suites must not read it as their input
  while IFS=$'\t' read -r -u 3 suite shard state minutes rest; do
    [ "$shard" = "$only" ] || continue
    checks=(); [ "$rest" = none ] || read -ra checks <<<"$rest"
    echo "::group::$suite"
    start=$SECONDS; rc=0
    timeout "$((minutes * 60))" bash "tests/${suite}_test.sh" ${checks[@]+"${checks[@]}"} > "$raw" 2>&1 </dev/null || rc=$?
    bash ci/safe-output.sh filter <"$raw" > "$OUT/$suite.log"
    cat "$OUT/$suite.log"
    echo "::endgroup::"
    passed=$(grep -c '^PASS' "$raw" || true)
    failed=$(grep -c '^FAIL' "$raw" || true)
    echo "$suite: exit $rc, $passed passed, $failed failed, $((SECONDS - start)) s"
    printf '%s\t%s\t%s\t%s\t%s\n' "$suite" "$rc" "$passed" "$failed" "$((SECONDS - start))" >> "$OUT/results-$only.tsv"
  done 3< <(wanted "$@")
  rm -f "$raw"
}

summary() {
  local dir=$1 suite shard state minutes rest row rc p f secs result red=0 trial=0 ok=0 total=0 table='' logs='' log
  shift
  while IFS=$'\t' read -r suite shard state minutes rest; do
    total=$((total + 1))
    row=$(find "$dir" -name "results-$shard.tsv" -exec awk -F'\t' -v s="$suite" '$1 == s' {} + | head -1)
    if [ -z "$row" ]; then
      rc=none p=- f=- secs=- result="**did not run**"
    else
      IFS=$'\t' read -r _ rc p f secs <<<"$row"
      case $rc in 0) result=pass ;; 124) result="**FAIL** (over $minutes minutes)" ;; *) result="**FAIL** (exit $rc)" ;; esac
    fi
    if [ "$rc" = 0 ]; then ok=$((ok + 1))
    elif [ "$state" = proven ]; then red=$((red + 1))
    else trial=$((trial + 1)); result="$result, on trial"; fi
    table+="| $suite | $shard | $result | $p | $f | $secs |"$'\n'
    log=$(find "$dir" -name "$suite.log" | head -1)
    if [ -n "$log" ] && [ "$rc" != 0 ]; then
      logs+="<details><summary>$suite</summary>"$'\n\n```\n'
      # its FAIL lines, or how it ended when it never got to one
      logs+=$(grep '^FAIL' "$log" | head -40 | cut -c1-600 || true)
      grep -q '^FAIL' "$log" || logs+=$(tail -n 15 "$log" | cut -c1-600)
      logs+=$'\n```\n</details>\n'
    fi
  done < <(wanted "$@")
  echo "## Nightly full-stack run"
  echo
  echo "$ok of $total suites passed. $red proven suites failed, $trial suites on trial failed."
  echo
  echo "| Suite | Runner | Result | Passed | Failed | Seconds |"
  echo "|---|---|---|---|---|---|"
  printf '%s' "$table"
  if [ -n "$logs" ]; then echo; echo "### Failures"; echo; printf '%s' "$logs"; fi
  echo
  echo "### Not run at night"
  echo
  entries | awk -F'\t' '$2 == "-" { print "- " $1 ": " $5 }'
  [ "$total" -gt 0 ] && [ "$red" = 0 ]
}

case ${1:-} in
  check) check ;;
  shards) shift; shards "$@" ;;
  run) shift; run "${1:?shard}" "${@:2}" ;;
  summary) shift; summary "${1:?folder with the results}" "${@:2}" ;;
  *) sed -n '2,9p' "$0" >&2; exit 2 ;;
esac
