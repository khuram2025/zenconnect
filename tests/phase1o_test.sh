#!/usr/bin/env bash
# ZenConnect Phase 1o: service identity for AI gateway calls (build plan task P0-05, ADR 0025).
#   keys      conv-intel, channels, ivr-studio and reporting each have their own key, published for the gateway
#   accepted  a 60 s token signed with each service's key (and the voice agent's) is accepted for its own subject
#   refused   a key used for another subject, the wrong audience, an expired token, a one-hour token and an
#             unknown key id are all refused (401)
#   live      reporting ("Ask your reports" with no forwarded token) and ivr-studio (AI builder) call the gateway
#             with their own tokens: ai.turn.* events name the caller
#   rotate    reporting's key is rotated and the old one retired while the gateway keeps running: during the
#             overlap both keys work; after retire only the new one does; reporting keeps working
#   static    no running container has AI_GATEWAY_TOKEN, and the stack file sets none
#   tests/phase1o_test.sh                all checks
#   tests/phase1o_test.sh accepted live  selected checks
# Run as the stack's owner (docker access); needs no AI keys (the mock models answer).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
TOOLS="$ROOT/tests/tools"
VENV="$ROOT/tests/.venv"
SECRETS="$COMPOSE_DIR/secrets"
WORK=$(mktemp -d /tmp/zen_p1o.XXXXXX)
trap '[ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"' EXIT

set -a; . "$COMPOSE_DIR/.env"; set +a
A=acme.local
GW=http://127.0.0.1:8091
CALLERS=(conv-intel channels ivr-studio reporting)
declare -A ENVF=([conv-intel]=conv-intel.env [channels]=channels.env [ivr-studio]=ivr-studio.env [reporting]=reporting.env)

ALL=(keys accepted refused live rotate static)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

[ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
"$VENV/bin/python" -c "import nats" 2>/dev/null || "$VENV/bin/pip" install -q nats-py==2.10.0 >/dev/null
zc() { "$VENV/bin/python" "$TOOLS/zc_nats.py" "$@"; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = '$A'")
[ -n "$TA" ] || { echo "tenant $A not found"; exit 1; }

DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "$TA" -sub "$3" -roles "$1" -aud "$2"; }
# svc <key file> <kid> <sub> [aud] [ttl] [age] -> token signed with a service key
svc() { python3 "$TOOLS/svc_token.py" "$1" "$2" "$3" "${4:-ai-gateway}" "$TA" "${5:-60}" "${6:-0}"; }
kid_of() { sed -n 's/^AI_GATEWAY_SIGNING_KID=//p' "$SECRETS/${ENVF[$1]}" | tail -1; }
# gw_code <token> -> HTTP status of an authenticated gateway read
gw_code() { curl -s -m 5 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $1" "$GW/api/v1/tenants/$TA/ai/features"; }
started() { docker inspect -f '{{.State.StartedAt}}' "$("${DC[@]}" ps -q "$1")" 2>/dev/null; }
wait_http() {  # url seconds
  local i; for i in $(seq 1 "$2"); do curl -sf -m 2 -o /dev/null "$1" && return 0; sleep 1; done; return 1
}
# A question the built-in rules (P2-16) cannot plan, so reporting has to ask the AI gateway; a question the
# rules answer ("how many calls did we answer today?") never reaches the gateway.
ask() {  # reporting "Ask your reports" without a forwarded gateway token -> reporting signs its own
  curl -s -m 60 -X POST -H "Authorization: Bearer $(tok tenant_admin,supervisor reporting zc-test-admin)" \
    -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
    -d '{"question":"Which customers mentioned a competitor most often this month?","time_zone":"UTC"}' "http://127.0.0.1:8104/api/v1/tenants/$TA/reporting/analytics/ask"
}
generate() {
  curl -s -m 120 -X POST -H "Authorization: Bearer $(tok tenant_admin ivr-studio zc-test-admin)" \
    -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' \
    -d '{"prompt":"Press 1 for sales, 2 for support"}' "http://127.0.0.1:8092/api/v1/tenants/$TA/ivr/generate"
}
callers_since() {  # seq -> sorted unique callers on ai.turn.* events
  zc collect ZC_AI "$1" | jq -r 'select(.subject | test("\\.ai\\.turn\\.")) | .event.data.caller // "none"' | sort -u | tr '\n' ' '
}

check_keys() {
  local s bad=() line
  for s in "${CALLERS[@]}"; do
    line=$(python3 "$COMPOSE_DIR/caller-keys.py" show "$s" "$SECRETS/${ENVF[$s]}")
    info "$line"
    [ -n "$(kid_of "$s")" ] || [ "$s" = conv-intel ] || bad+=("$s: no key id in ${ENVF[$s]}")
    local k; k=$(kid_of "$s"); k=${k:-$s}
    jq -e --arg k "$k" '[.keys[].kid] | index($k)' "$SECRETS/ai-gateway-callers/$s.json" >/dev/null || bad+=("$s: $k not published")
    [ "$(stat -c %a "$SECRETS/${ENVF[$s]}")" = 600 ] || bad+=("$s: ${ENVF[$s]} is not 600")
  done
  [ ${#bad[@]} -eq 0 ] && pass keys "conv-intel, channels, ivr-studio and reporting each sign with their own key; public keys published, private keys 600" \
    || fail keys "${bad[*]}"
}

check_accepted() {
  local s k c out=() bad=()
  for s in "${CALLERS[@]}"; do
    k=$(kid_of "$s"); k=${k:-$s}
    c=$(gw_code "$(svc "$SECRETS/${ENVF[$s]}" "$k" "service:$s")")
    out+=("$s=$c"); [ "$c" = 200 ] || bad+=("$s=$c")
  done
  c=$(gw_code "$(svc "$SECRETS/voice-agent/signing.seed" voice-agent service:voice-agent)")
  out+=("voice-agent=$c"); [ "$c" = 200 ] || bad+=("voice-agent=$c")
  info "gateway answers: ${out[*]}"
  [ ${#bad[@]} -eq 0 ] && pass accepted "each service's own 60 s token is accepted for its own subject (5 services)" || fail accepted "${bad[*]}"
}

check_refused() {
  local ch kch out=() bad=()
  ch="$SECRETS/channels.env"; kch=$(kid_of channels); kch=${kch:-channels}
  local -A cases=(
    ["channels key as the voice agent"]="$(svc "$ch" "$kch" service:voice-agent)"
    ["channels key as a person"]="$(svc "$ch" "$kch" user:zc-test-admin)"
    ["voice agent key as reporting"]="$(svc "$SECRETS/voice-agent/signing.seed" voice-agent service:reporting)"
    ["wrong audience (integrations)"]="$(svc "$ch" "$kch" service:channels integrations)"
    ["expired"]="$(svc "$ch" "$kch" service:channels ai-gateway 60 600)"
    ["one-hour lifetime"]="$(svc "$ch" "$kch" service:channels ai-gateway 3600)"
    ["unknown key id"]="$(svc "$ch" channels-unknown service:channels)"
  )
  local name c
  for name in "${!cases[@]}"; do
    c=$(gw_code "${cases[$name]}")
    out+=("$name=$c"); [ "$c" = 401 ] || bad+=("$name=$c")
  done
  info "${out[*]}"
  [ ${#bad[@]} -eq 0 ] && pass refused "another service's subject, a person's subject, wrong audience, expired, one-hour and unknown-key tokens are all refused (7 cases, 401)" \
    || fail refused "${bad[*]}"
}

check_live() {
  local s0 a g callers
  s0=$(zc last-seq ZC_AI)
  a=$(ask); g=$(generate)
  sleep 2
  callers=$(callers_since "$s0")
  info "ask: $(jq -c '{status: .status, error: (.error // .detail // null)}' <<<"$a" 2>/dev/null || echo "$a" | head -c 200)"
  info "generate: $(jq -c '{generator, notes: (.notes // [] | .[:2])}' <<<"$g" 2>/dev/null || echo "$g" | head -c 200)"
  info "ai.turn callers: $callers"
  local bad=()
  [[ " $callers " == *" service:reporting "* ]] || bad+=("no gateway turn from service:reporting")
  [[ " $callers " == *" service:ivr-studio "* ]] || bad+=("no gateway turn from service:ivr-studio")
  grep -qiE 'unauthenticated|invalid token|no AI gateway token' <<<"$a$g" && bad+=("a service was refused by the gateway")
  [ ${#bad[@]} -eq 0 ] && pass live "reporting and the IVR builder called the gateway with their own tokens (ai.turn caller service:reporting, service:ivr-studio)" \
    || fail live "${bad[*]}"
}

check_rotate() {
  local gw0 old_kid old_seed new_kid c_old c_new c_old2 c_new2 s0 callers
  gw0=$(started ai-gateway)
  old_kid=$(kid_of reporting); old_kid=${old_kid:-reporting}
  old_seed="$WORK/reporting.old"; (umask 077; sed -n 's/^AI_GATEWAY_SIGNING_KEY=//p' "$SECRETS/reporting.env" > "$old_seed")
  bash "$COMPOSE_DIR/service-keys.sh" rotate reporting | sed 's/^/     /'
  new_kid=$(kid_of reporting)
  "${DC[@]}" up -d reporting >/dev/null 2>&1
  wait_http http://127.0.0.1:8104/healthz 60 || info "reporting not answering after 60 s"
  sleep 11  # the gateway re-reads the callers directory within 10 s
  c_old=$(gw_code "$(svc "$old_seed" "$old_kid" service:reporting)")
  c_new=$(gw_code "$(svc "$SECRETS/reporting.env" "$new_kid" service:reporting)")
  info "overlap: old $old_kid=$c_old, new $new_kid=$c_new"
  bash "$COMPOSE_DIR/service-keys.sh" retire reporting | sed 's/^/     /'
  sleep 11
  c_old2=$(gw_code "$(svc "$old_seed" "$old_kid" service:reporting)")
  c_new2=$(gw_code "$(svc "$SECRETS/reporting.env" "$new_kid" service:reporting)")
  s0=$(zc last-seq ZC_AI); ask >/dev/null; sleep 2; callers=$(callers_since "$s0")
  info "retired: old=$c_old2, new=$c_new2; reporting's next ask reached the gateway as: $callers"
  local bad=()
  [ "$new_kid" != "$old_kid" ] || bad+=("key id did not change")
  [ "$c_old" = 200 ] && [ "$c_new" = 200 ] || bad+=("overlap old=$c_old new=$c_new")
  [ "$c_old2" = 401 ] && [ "$c_new2" = 200 ] || bad+=("after retire old=$c_old2 new=$c_new2")
  [[ " $callers " == *" service:reporting "* ]] || bad+=("reporting did not reach the gateway with its new key")
  [ "$(started ai-gateway)" = "$gw0" ] || bad+=("the gateway restarted")
  [ ${#bad[@]} -eq 0 ] && pass rotate "reporting's key rotated ($old_kid -> $new_kid) and the old one retired without restarting the gateway; reporting kept working" \
    || fail rotate "${bad[*]}"
}

check_static() {
  local c n=0 hits=()
  for c in $("${DC[@]}" ps -q); do
    n=$((n + 1))
    docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$c" | grep -q '^AI_GATEWAY_TOKEN=' && hits+=("$(docker inspect -f '{{.Name}}' "$c")")
  done
  grep -q 'AI_GATEWAY_TOKEN' "$COMPOSE_DIR/docker-compose.yml" && hits+=("docker-compose.yml")
  [ ${#hits[@]} -eq 0 ] && pass static "no shared static gateway token: none of $n running containers has AI_GATEWAY_TOKEN, and the stack file sets none" \
    || fail static "AI_GATEWAY_TOKEN found in: ${hits[*]}"
}

for c in "${CHECKS[@]}"; do "check_$c"; done
echo
echo "== Phase 1o summary =="
printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
