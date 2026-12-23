#!/usr/bin/env bash
# What a full-stack test run may show in a job log or an artifact: which checks passed or failed and their results. SIP
# messages, service logs, addresses, long numbers, ids and secrets stay on the runner.
#   ci/safe-output.sh run <command ...>   run a test script; print its checks through the filter; keep its exit code
#   ci/safe-output.sh filter              the same for output that comes in on stdin
#   ci/safe-output.sh states              the containers that are not well, without their logs
#   ci/safe-output.sh check               the filter against made-up output
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)

# From "PASS|FAIL|SKIP (check) text" and "RESULT:" lines only: plain words, short numbers, and key=value with one of
# these for a field that the test scripts name in their results. Everything else becomes [..], and so does what follows a word such as "password". The summary's repeats go.
fields() { # the known fields: those in the results of the test scripts (also when jq writes them), and the services
  grep -hE '(^|[^a-zA-Z_])(pass|fail|skip) |[+]=|(^|[^a-z_])result[+]?="|[a-z0-9_]=\\\(' "$ROOT"/tests/*_test.sh 2>/dev/null | grep -oE '[A-Za-z][A-Za-z0-9_]*=' | tr -d = | sort -u || true
  grep -oE '^  [a-z][a-z0-9-]*:' "$ROOT/deploy/compose/docker-compose.yml" 2>/dev/null | tr -d ' :' | sort -u || true
}

filter() {
  LC_ALL=C awk -v fields="${KNOWN_FIELDS-$(fields | tr '\n' ' ')}" '
    BEGIN {n = split(fields, f, " "); for (i = 1; i <= n; i++) known[f[i]] = 1}
    function number(t) {return t ~ /^-?[0-9][0-9]?[0-9]?[0-9]?[0-9]?[0-9]?([.][0-9][0-9]?[0-9]?)?(ms|s|%|kB|MB)?$/}
    function plain(t) {return length(t) <= 24 && t ~ /^[A-Za-z][a-z]*([-_\/][A-Za-z]+)*$/ || length(t) <= 24 && t ~ /^[A-Z_]+$/}
    function numbers(t,  p, n, i) {
      n = split(t, p, /[,\/|]/); if (n < 2 || n > 8) return 0
      for (i = 1; i <= n; i++) if (!number(p[i])) return 0
      return 1
    }
    function secret(t) {return tolower(t) ~ /pass(word|wd)?$|passwd|secret|token|key$|authorization|digest|bearer|credential|cookie|nonce|^pin$|^pw$|^code$/}
    function safe(t,  k, v) {
      if (t ~ /^([<>=+&-]|<=|>=)$/ || number(t) || numbers(t) || plain(t)) return 1
      if (t !~ /^[A-Za-z][A-Za-z0-9_-]*=/) return 0
      k = t; sub(/=.*/, "", k); v = substr(t, length(k) + 2)
      return k in known && !secret(k) && (v == "" || number(v) || numbers(v) || plain(v))
    }
    {sub(/\r$/, "")}
    /^(PASS|FAIL|SKIP) \([A-Za-z0-9_-]+\)( |$)/ {start = 3}
    /^RESULT: / {start = 2}
    !start {next}
    {
      out = $1; if (start == 3) out = out " " $2
      hide = gap = 0
      for (i = start; i <= NF && i < start + 60; i++) {
        t = $i; end = ""
        sub(/^[(]+/, "", t); if (match(t, /[),;:.]+$/)) {end = substr(t, RSTART); t = substr(t, 1, RSTART - 1)}
        if (t == "") continue
        if (!hide && safe(t)) {out = out " " t (end ~ /[,;:]/ ? substr(end, length(end)) : ""); gap = 0}
        else if (!gap) {out = out " [..]"; gap = 1}
        hide = secret(t) || (hide && t ~ /^[=:]+$/) || (t ~ /=$/ && secret(substr(t, 1, length(t)-1)))
      }
      start = 0
      if (out in seen) next
      seen[out] = 1; print out
      if (out ~ /^FAIL/) failed = 1
      if (out ~ /^(PASS|FAIL|SKIP)/) {split(out, w, " "); last = w[1] " " w[2]}
    }
    END {if (!failed) print "last check: " (last ? last : "none")}
  '
}

run() {
  local raw rc=0
  raw=$(mktemp)
  "$@" >"$raw" 2>&1 </dev/null || rc=$?
  filter <"$raw"; rm -f "$raw"
  echo "exit $rc"
  return "$rc"
}

states() {
  local c names row shown=0 unknown=0 unchecked=0
  if ! names=$(docker ps -a --filter label=com.docker.compose.project=zenconnect --format '{{.Names}}' 2>/dev/null | sort); then
    echo "container states not known: docker does not list them"; return 1
  fi
  [ -n "$names" ] || { echo "there are no containers"; return 1; }
  while IFS= read -r c; do
    row=$(docker inspect -f '{{.Name}} state={{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} exit={{.State.ExitCode}} restarts={{.RestartCount}}' "$c" 2>/dev/null) || row=''
    if [[ ! $row =~ ^/[a-zA-Z0-9_.-]+\ state=(created|restarting|running|removing|paused|exited|dead)\ health=(none|starting|healthy|unhealthy)\ exit=[0-9]+\ restarts=[0-9]+$ ]]; then
      unknown=$((unknown + 1)); continue # the others are still shown
    fi
    case $row in
      *' state=running health=healthy exit=0 restarts=0') continue ;;
      *' state=running health=none exit=0 restarts=0') unchecked=$((unchecked + 1)); continue ;;
    esac
    echo "${row#/}"; shown=1
  done <<<"$names"
  [ "$unknown" = 0 ] || { echo "container states not known: $unknown of $(wc -l <<<"$names" | tr -d ' ')"; return 1; }
  if [ "$unchecked" != 0 ]; then echo "$unchecked running without health checks";
  elif [ "$shown" = 0 ]; then echo "every container is running and healthy"; fi
}

check() {
  local got want KNOWN_FIELDS="rc initial_rc valid_rc cause codes id secret"
  got=$(filter <<'RAW'
starting
INVITE sip:1001@10.0.0.9 SIP/2.0
2026-01-01 10:00:00 [ERR] sofia.c password=hunter2
PASS (tls) 1001 registered over TLS in 120 ms
FAIL (register) initial_rc=1 valid_rc=5550100000 extension=1001 secret=hunter Authorization: Digest username="1001", response="0a1b"
FAIL (echo) audio 120/250 frames; To: <sip:+15550100000@acme.local> cause=NORMAL_CLEARING
FAIL (login) wrong password opensesame for auditor@acme.local, HTTP 401
     token eyJhbGciOiJub25lIn0
FAIL (ids) call 6c0c1e0e-1b8a-4b4a-9b8b-1b7d6a4c2f10 from 15550100000 at 192.0.2.7: codes=200,403 id=9f86d081884c
===== SUMMARY =====
PASS (tls) 1001 registered over TLS in 120 ms
RESULT: FAILURES (1/5 passed)
RAW
  )
  want='PASS (tls) 1001 registered over TLS in 120 ms
FAIL (register) initial_rc=1 [..]
FAIL (echo) audio 120/250 frames; To: [..] cause=NORMAL_CLEARING
FAIL (login) wrong password [..] for [..] HTTP 401
FAIL (ids) call [..] from [..] at [..] codes=200,403 [..]
RESULT: FAILURES 1/5 passed'
  [ "$got" = "$want" ] || { echo "safe-output: the filter does not do what it should"; diff <(echo "$want") <(echo "$got"); return 1; }
  got=$(printf 'PASS (a) ok\nTraceback: secret\n' | filter)
  [ "$got" = $'PASS (a) ok\nlast check: PASS (a)' ] || { echo "safe-output: a script that stopped early: $got"; return 1; }
  got=$(run bash -c 'echo "FAIL (a) rc=7"; exit 7') && { echo "safe-output: run lost the exit code"; return 1; }
  [ "$got" = $'FAIL (a) rc=7\nexit 7' ] || { echo "safe-output: run printed: $got"; return 1; }
  got=$(echo "FAIL (demo) password = orange token: yellow pin : 1234 password= pink" | filter)
  [ "$got" = "FAIL (demo) password [..] token: [..] pin [..]" ] || return 1
  check_states || return 1
  echo "safe-output: the filter keeps check names and results only"
}

# states against a made-up docker: names, and what inspect says of each ("-": it fails)
check_states() {
  local want listed said got rc n=0
  while IFS='|' read -r want listed said; do
    n=$((n + 1)); rc=0
    got=$(
      docker() {
        if [ "$1" = ps ]; then [ "$listed" != - ] || return 1; [ -z "$listed" ] || tr ' ' '\n' <<<"$listed"; return 0; fi
        local s; s=$(tr ';' '\n' <<<"$said" | sed -n "s/^${!#}: //p"); [ "$s" != - ] || return 1; echo "/${!#} $s"
      }
      states
    ) || rc=$?
    [ "$rc $(tr '\n' ';' <<<"$got")" = "$want" ] || { echo "safe-output: states case $n said: $rc $got"; return 1; }
  done <<'CASES'
0 b state=exited health=none exit=0 restarts=0;|a b|a: state=running health=healthy exit=0 restarts=0;b: state=exited health=none exit=0 restarts=0
0 b state=running health=unhealthy exit=0 restarts=0;1 running without health checks;|a b|a: state=running health=none exit=0 restarts=0;b: state=running health=unhealthy exit=0 restarts=0
0 a state=running health=healthy exit=0 restarts=3;|a|a: state=running health=healthy exit=0 restarts=3
0 a state=exited health=none exit=1 restarts=0;|a|a: state=exited health=none exit=1 restarts=0
1 container states not known: docker does not list them;|-|
1 there are no containers;||
1 b state=dead health=none exit=137 restarts=0;container states not known: 1 of 2;|a b|a: -;b: state=dead health=none exit=137 restarts=0
1 container states not known: 1 of 1;|a|a: state=running password=hunter2
CASES
}

case ${1:-} in
  run) shift; run "${@:?command}" ;;
  filter | states | check) "$1" ;;
  *) sed -n '2,7p' "$0" >&2; exit 2 ;;
esac
