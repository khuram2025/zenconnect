#!/usr/bin/env bash
# ZenConnect Phase 6d: no secrets in the logs (build plan P6-06) on a running stack.
#   values    no secret from .env (passwords, keys, tokens: every variable whose name says so, value 8+ chars)
#             appears in any container's log of the last LOG_HOURS hours (default 168 = the log retention)
#   patterns  no signed token (JWT), bearer header, private key block or "password=<value>" in those logs
#   store     the ops log store (System > Logs, support bundle), when the stack sends logs to it, holds none
#             of the .env secrets either
#   tests/phase6d_test.sh [check ...]
# The secret values are read from .env into memory and compared with fixed-string grep fed through a pipe:
# never printed, never on a command line, never written to disk. Hits are reported by variable name and
# service only. Also printed, for the data-flow statement: how many log lines per service carry something
# shaped like a phone number or an email address (information, not a failure). Run as the stack's owner.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
HOURS=${LOG_HOURS:-168}
WORK=$(mktemp -d /tmp/zen_p6d.XXXXXX); chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT

ALL=(values patterns store)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

# Secret names and values (values stay in this array).
declare -A SECRET=()
while IFS= read -r line; do
  k=${line%%=*}; v=${line#*=}; v=${v%\"}; v=${v#\"}
  [[ $k =~ (PASSWORD|SECRET|_KEY$|_KEY_|TOKEN|PASSPHRASE) ]] || continue
  [[ $k == *_ID ]] && continue
  [ ${#v} -ge 8 ] || continue
  SECRET[$k]=$v
done < <(grep -E '^[A-Z0-9_]+=' "$COMPOSE_DIR/.env")
info "${#SECRET[@]} secrets in .env to look for: ${!SECRET[*]}"

# Every service's log of the last $HOURS hours, prefixed with the service name.
"${DC[@]}" logs --no-color --since "${HOURS}h" > "$WORK/all.log" 2>/dev/null </dev/null
chmod 600 "$WORK/all.log"
info "logs of the last ${HOURS} h (or since each container was last created): $(wc -l < "$WORK/all.log") lines, $(du -h "$WORK/all.log" | cut -f1)"
svc_of() { sed -E 's/^([a-z0-9-]+)-[0-9]+ +\|.*/\1/' | sort | uniq -c | sort -rn | awk '{printf "%s%s %s", (NR>1?", ":""), $2, $1}'; }

check_values() {
  local k hits=() n
  for k in "${!SECRET[@]}"; do
    n=$(grep -cFf <(printf '%s\n' "${SECRET[$k]}") "$WORK/all.log")
    [ "$n" -gt 0 ] && hits+=("$k in $n lines ($(grep -Ff <(printf '%s\n' "${SECRET[$k]}") "$WORK/all.log" | svc_of))")
  done
  [ ${#hits[@]} -eq 0 ] && pass values "none of ${#SECRET[@]} .env secrets appears in $(wc -l < "$WORK/all.log") log lines" ||
    fail values "${hits[*]}"
}

check_patterns() {
  local name re n bad=()
  declare -A P=(
    [jwt]='eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}'
    [bearer]='[Bb]earer +[A-Za-z0-9._~+/-]{20,}'
    [private_key]='-----BEGIN [A-Z ]*PRIVATE KEY-----'
    [password_value]='(password|passwd|secret|api_key|apikey)["'"'"']? *[:=] *["'"'"']?[A-Za-z0-9!#$%^&*._+/-]{6,}'
  )
  for name in "${!P[@]}"; do
    re=${P[$name]}
    n=$(grep -cEi -- "$re" "$WORK/all.log")
    if [ "$n" -gt 0 ]; then
      bad+=("$name in $n lines ($(grep -Ei -- "$re" "$WORK/all.log" | svc_of))")
      # Show where, with anything after the key masked.
      grep -Ei -- "$re" "$WORK/all.log" | head -3 | sed -E 's/(eyJ[A-Za-z0-9_-]{4})[A-Za-z0-9_.-]+/\1…/g; s/([Bb]earer +)[^ ]+/\1…/g; s/((password|passwd|secret|api_key|apikey)["'"'"']? *[:=] *["'"'"']?)[^ ,}"]+/\1…/Ig' |
        cut -c1-200 | while read -r l; do info "  $name: $l"; done
    fi
  done
  [ ${#bad[@]} -eq 0 ] && pass patterns "no signed token, bearer header, private key or password value in the logs" || fail patterns "${bad[*]}"
}

check_store() {
  local vol k n hits=()
  vol=$(docker volume ls --format '{{.Name}}' | grep -E '_zc_ops_logs$|^zc_ops_logs$' | head -1)
  local files; files=$( [ -n "$vol" ] && docker run --rm -v "$vol:/v:ro" --entrypoint sh postgres:16-alpine -c 'find /v -type f | wc -l' 2>/dev/null || echo 0)
  if [ "${files:-0}" = 0 ]; then
    pass store "the ops log store holds no files (this stack logs with Docker's json-file driver; the values check covers it)"
    return
  fi
  for k in "${!SECRET[@]}"; do
    n=$(printf '%s\n' "${SECRET[$k]}" | docker run --rm -i -v "$vol:/v:ro" --entrypoint sh postgres:16-alpine -c 'grep -rlFf /dev/stdin /v | wc -l')
    [ "$n" -gt 0 ] && hits+=("$k in $n files")
  done
  [ ${#hits[@]} -eq 0 ] && pass store "none of the .env secrets is in the ops log store ($files files)" || fail store "${hits[*]}"
}

for c in "${CHECKS[@]}"; do
  case $c in
    values) check_values ;; patterns) check_patterns ;; store) check_store ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "Personal data shapes in the logs (information for the data-flow statement):"
echo "     phone-like numbers: $(grep -E '(\+|\b00)[1-9][0-9]{7,14}\b' "$WORK/all.log" | svc_of)"
echo "     email addresses:    $(grep -E '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' "$WORK/all.log" | svc_of)"
echo
echo "===== PHASE 6d SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
