#!/usr/bin/env bash
# ZenConnect Phase 6i: supervisors limited to their own queues (build plan P6-05 "roles scoped by queue", ADR 0035 s8,
# migration 115) on a running stack, in a throwaway company (zz-p6i-*) that the test creates and deletes. Never
# touches acme, globex or the demo companies, and never changes the rule of any other company.
#   defaults   a company without the rule: a supervisor sees every call in team call history, coaching and reports
#   rule       only an administrator sets "own queues" (supervisors 403, a wrong value 422); audited and in the
#              settings history
#   calls      a limited supervisor sees only calls through their queue or answered by its agents (list and totals);
#              a supervisor with no queue sees none; an administrator who is also a supervisor sees all
#   live       the live snapshot holds only their queue and its agents
#   reports    reports through the reporting service count only their queue and its agents' calls; conversation
#              figures, schedules and the whole-company forecast refuse them
#   intel      call intelligence lists only their queue's and agents' conversations (others 404); company-wide
#              insights refuse them
#   coaching   coaching moments, people and plans hold only their team
#   recordings the recordings service lists and opens only their queue's and agents' recordings (others 404)
#   inbox      the messaging inbox lists and opens only their queue's and agents' conversations (others 404);
#              company-wide surveys refuse them
#   refused    Ask answers their number questions (limited) and refuses why-questions; out-of-scope recordings 403
#   report     the access report marks who is limited
#   back       back to "the whole company": everything returns at their next request
#   tests/phase6i_test.sh            all checks (they build on each other: run them together)
# Signs in as the platform admin from secrets/web-admin-logins.txt (read by the script, never printed).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
WORK=$(mktemp -d /tmp/zen_p6i.XXXXXX)
set -a; . "$COMPOSE_DIR/.env"; set +a
LOGINS="$COMPOSE_DIR/secrets/web-admin-logins.txt"
WA=http://127.0.0.1:8090/api/v1

ALL=(defaults rule calls live reports intel coaching recordings inbox refused report back)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
q() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX -c "$1" </dev/null; }

T=$(python3 -c 'import uuid; print(uuid.uuid4())')
TAG="p6i$(date +%s)"
DOM="zz-p6i.test"
PW="Sc$(python3 -c 'import secrets; print(secrets.token_urlsafe(14))')-5k"
SALES=$(python3 -c 'import uuid; print(uuid.uuid4())'); SUPPORT=$(python3 -c 'import uuid; print(uuid.uuid4())')

# Sign-ins are limited to 10 a minute per address: pace them (count kept in a file; logins run inside $(...)).
PACE="$WORK/pace"; echo "0 $(date +%s)" > "$PACE"
pace() {
  local n t0; read -r n t0 < "$PACE"
  if [ "$n" -ge 8 ]; then
    local wait=$(( 62 - ($(date +%s) - t0) )); [ $wait -gt 0 ] && { info "(waiting ${wait}s for the sign-in limit)" >&2; sleep $wait; }
    n=0; t0=$(date +%s)
  fi
  [ "$n" -eq 0 ] && t0=$(date +%s)
  echo "$((n + 1)) $t0" > "$PACE"
}
http() {  # jar method path [json] -> body in $WORK/out, prints the status
  curl -s -m 60 -X "$2" -b "$WORK/$1.jar" -c "$WORK/$1.jar" ${4:+-H 'Content-Type: application/json'} -H 'X-Requested-With: zenconnect' \
    -o "$WORK/out" -w '%{http_code}' ${4:+--data-binary "$4"} "$WA$3"
}
login() {  # jar email password -> status
  pace
  rm -f "$WORK/$1.jar"
  http "$1" POST /auth/login "$(jq -nc --arg e "$2" --arg p "$3" '{email: $e, password: $p}')"
}
calls() {  # jar -> "count total" of team call history
  local l s n t
  l=$(http "$1" GET "/tenants/$T/analytics/calls?limit=100"); n=$(jq '.items | length' "$WORK/out" 2>/dev/null)
  s=$(http "$1" GET "/tenants/$T/analytics/calls/summary"); t=$(jq '.total' "$WORK/out" 2>/dev/null)
  [ "$l" = 200 ] && [ "$s" = 200 ] && echo "$n $t" || echo "status $l/$s"
}
reports() { http "$1" GET "/svc/reporting/tenants/$T/reporting/catalog"; }
calls_report() {  # jar -> number of calls in a report over the last six months, or the status
  local c; c=$(http "$1" POST "/svc/reporting/tenants/$T/reporting/query" '{"metrics": ["calls"], "period": {"preset": "last_6_months"}}')
  [ "$c" = 200 ] && jq -r '[.rows[]?.calls] | add // 0' "$WORK/out" || echo "status $c"
}

cleanup() {
  q "DELETE FROM chn_conversations WHERE tenant_id = '$T'" >/dev/null
  q "DELETE FROM chn_accounts WHERE tenant_id = '$T'" >/dev/null
  q "DELETE FROM web_users WHERE tenant_id = '$T'" >/dev/null
  q "DELETE FROM tenants WHERE id = '$T' AND slug LIKE 'zz-p6i-%'" >/dev/null || echo "could not delete test company $T"
  local left; left=$(q "SELECT count(*) FROM tenants WHERE id = '$T'")
  [ "$left" = 0 ] && echo "     test company removed" || echo "     WARNING: test company left"
  unset PW
  local n t0; read -r n t0 < "$PACE"
  local wait=$(( 62 - ($(date +%s) - t0) )); [ "$n" -gt 0 ] && [ $wait -gt 0 ] && { echo "     waiting ${wait}s so the next script's sign-ins are not limited"; sleep $wait; }
  [ -n "${KEEP_WORK:-}" ] && echo "work files kept in $WORK" || rm -rf "$WORK"
}
trap cleanup EXIT

pw=$(awk -v e="admin@zenconnect.local" '{for (i = 1; i < NF; i++) if ($i == e) print $(i + 1)}' "$LOGINS" 2>/dev/null | head -1)
[ -n "$pw" ] || { echo "no platform admin login in $LOGINS"; exit 1; }
ROOTC=$(login root admin@zenconnect.local "$pw")
unset pw
[ "$ROOTC" = 200 ] || { echo "platform admin sign-in failed ($ROOTC)"; exit 1; }

# --- the throwaway company: extensions, people, two queues (Sales supervised by Sara, Support by nobody) ----------
q "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('$T', 'zz-p6i-${T:0:8}', 'Scope test', 'zz-p6i-${T:0:8}.test')" >/dev/null
declare -A EXT=()
for e in 1001 1002 1003 1005 1006; do
  c=$(http root POST "/tenants/$T/extensions" "$(jq -nc --arg e "$e" '{extension: $e, display_name: ("Scope " + $e)}')")
  [ "$c" = 201 ] || { echo "could not create extension $e ($c)"; exit 1; }
  EXT[$e]=$(jq -r .id "$WORK/out")
done
for who in admin:tenant_admin:- sara:supervisor:1005 sam:supervisor:1006 boss:tenant_admin,supervisor:1001 bob:agent:1002; do
  IFS=: read -r n r e <<<"$who"
  body=$(jq -nc --arg m "$n.$TAG@$DOM" --arg n "Scope $n" --arg r "$r" --arg p "$PW" --arg s "${EXT[$e]:-}" \
    '{email: $m, display_name: $n, roles: ($r | split(",")), password: $p} + (if $s == "" then {} else {sip_subscriber_id: $s} end)')
  c=$(http root POST "/tenants/$T/users" "$body")
  [ "$c" = 201 ] || { echo "could not create $n ($c)"; exit 1; }
done
q "INSERT INTO acd_queues (id, tenant_id, name, display_name, number, supervisor_extensions) VALUES
     ('$SALES', '$T', 'sales', 'Sales', '8000', '{1005}'), ('$SUPPORT', '$T', 'support', 'Support', '8001', '{}');
   WITH a AS (INSERT INTO acd_agents (tenant_id, sip_subscriber_id, display_name) VALUES ('$T', ${EXT[1002]}, 'Bob') RETURNING id)
   INSERT INTO acd_queue_members (tenant_id, queue_id, agent_id, position) SELECT '$T', '$SALES', id, 1 FROM a" >/dev/null ||
  { echo "could not create the queues"; exit 1; }
# Four answered calls: through Sales (Bob), Bob direct, through Support (1003), Sara's own.
declare -A CDR=()
i=0
while IFS='|' read -r key ans queue; do
  id=$(python3 -c 'import uuid; print(uuid.uuid4())'); i=$((i + 1))
  qv=NULL; [ "$queue" != - ] && qv="'$queue'"
  CDR[$key]=$(q "INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, context, start_stamp, answer_stamp, end_stamp, duration, billsec, hangup_cause, recording_path)
       VALUES ('$T', '$id', '+15550100', '8000', 'default', now() - interval '$((60 - i)) minutes', now() - interval '$((60 - i)) minutes' + interval '5 seconds',
               now() - interval '$((59 - i)) minutes', 65, 60, 'NORMAL_CLEARING', '/var/lib/freeswitch/recordings/zz-p6i.test/$id.wav') RETURNING id")
  q "INSERT INTO rpt_calls (tenant_id, call_id, direction, caller_id_number, destination_number, extensions, answered_by_extension, queue_id, started_at, answered_at, ended_at, billsec)
       VALUES ('$T', '$id', 'inbound', '+15550100', '8000', '{$ans}', '$ans', $qv, now() - interval '$((60 - i)) minutes',
               now() - interval '$((60 - i)) minutes' + interval '5 seconds', now() - interval '$((59 - i)) minutes', 60)" >/dev/null
done <<EOF
sales|1002|$SALES
direct|1002|-
support|1003|$SUPPORT
own|1005|-
EOF
[ "${#CDR[@]}" = 4 ] || { echo "could not seed calls"; exit 1; }
# Call intelligence: one conversation through Sales (Bob), one through Support (1003).
q "INSERT INTO insight_conversations (tenant_id, call_id, status, agent_extension, queue_id, direction, ended_at) VALUES
     ('$T', 'p6i-intel-sales', 'ended', '1002', '$SALES', 'inbound', now()), ('$T', 'p6i-intel-support', 'ended', '1003', '$SUPPORT', 'inbound', now())" >/dev/null ||
  { echo "could not seed conversations"; exit 1; }
q "INSERT INTO coach_moments (tenant_id, call_id, agent_extension, source, kind, title, occurred_at) VALUES
     ('$T', 'p6i-intel-sales', '1002', 'manual', 'manual', 'Sales moment', now()), ('$T', 'p6i-intel-support', '1003', 'manual', 'manual', 'Support moment', now())" >/dev/null ||
  { echo "could not seed coaching moments"; exit 1; }
# Recordings (the recordings service's index): one through Sales (Bob), one through Support (1003).
q "INSERT INTO rec_recordings (tenant_id, call_id, path, status, direction, queue_id, agent_extension, extensions) VALUES
     ('$T', 'p6i-rec-sales', 'zz-p6i-${T:0:8}.test/20261216/p6i-rec-sales.wav', 'ready', 'inbound', '$SALES', '1002', '{1002}'),
     ('$T', 'p6i-rec-support', 'zz-p6i-${T:0:8}.test/20261216/p6i-rec-support.wav', 'ready', 'inbound', '$SUPPORT', '1003', '{1003}')" >/dev/null ||
  { echo "could not seed recordings"; exit 1; }
# Messaging: one conversation queued in Sales, one queued in Support.
q "INSERT INTO chn_accounts (id, tenant_id, kind, name, public_key) VALUES ('${T:0:8}-0000-4000-8000-0000000000a1', '$T', 'chat', 'Scope chat', 'p6iscope${T:0:8}key');
   WITH cu AS (INSERT INTO chn_customers (tenant_id, display_name) VALUES ('$T', 'Scope customer 1'), ('$T', 'Scope customer 2') RETURNING id),
        n AS (SELECT id, row_number() OVER (ORDER BY id) AS k FROM cu)
   INSERT INTO chn_conversations (id, tenant_id, account_id, channel, customer_id, status, queue_id, subject, last_message_at)
   SELECT gen_random_uuid(), '$T', '${T:0:8}-0000-4000-8000-0000000000a1', 'chat', n.id, 'queued',
          CASE n.k WHEN 1 THEN '$SALES'::uuid ELSE '$SUPPORT'::uuid END, CASE n.k WHEN 1 THEN 'p6i sales chat' ELSE 'p6i support chat' END, now() FROM n" >/dev/null ||
  { echo "could not seed conversations"; exit 1; }
for n in admin sara sam boss; do [ "$(login "$n" "$n.$TAG@$DOM" "$PW")" = 200 ] || { echo "$n sign-in failed"; exit 1; }; done

check_defaults() {
  local s co rp g gb
  s=$(calls sara); co=$(http sara GET "/tenants/$T/coaching/moments"); rp=$(reports sara)
  g=$(http admin GET "/tenants/$T/access-policy"); gb=$(jq -c '{supervisors_see, s: [.supervisors[] | [.display_name, (.queues | join("+"))]], q: .queues_without_supervisor}' "$WORK/out")
  info "no rule: Sara's team call history $s, coaching $co, reports $rp; policy $g $gb"
  [ "$s" = "4 4" ] && [ "$co" = 200 ] && [ "$rp" = 200 ] && [ "$g" = 200 ] &&
    [ "$gb" = '{"supervisors_see":"company","s":[["Scope sam",""],["Scope sara","Sales"]],"q":["Support"]}' ] &&
    pass defaults "no rule yet: a supervisor sees every call, coaching and reports, as before" ||
    fail defaults "calls $s coaching $co reports $rp policy $g $gb"
}

check_rule() {
  local sup bad put a h
  sup=$(http sara PUT "/tenants/$T/access-policy" '{"supervisors_see": "own_queues"}')
  bad=$(http admin PUT "/tenants/$T/access-policy" '{"supervisors_see": "teams"}')
  put=$(http admin PUT "/tenants/$T/access-policy" '{"supervisors_see": "own_queues"}'); local pb; pb=$(jq -r .supervisors_see "$WORK/out")
  http admin PUT "/tenants/$T/access-policy" '{"supervisors_see": "own_queues"}' >/dev/null
  a=$(q "SELECT string_agg(detail::text, ';') FROM audit_log WHERE tenant_id = '$T' AND action = 'security.access_policy_changed'")
  h=$(q "SELECT count(*) FROM cfg_changes WHERE tenant_id = '$T' AND table_name = 'access_policy'")
  info "supervisor setting it $sup; wrong value $bad; administrator $put -> $pb; audit $a; settings history rows $h"
  [ "$sup" = 403 ] && [ "$bad" = 422 ] && [ "$put" = 200 ] && [ "$pb" = own_queues ] &&
    [ "$a" = '{"supervisors_see": {"to": "own_queues", "from": "company"}}' ] && [ "${h:-0}" -ge 1 ] &&
    pass rule "only an administrator sets \"own queues\" (supervisors 403, wrong value 422); audited once and in the settings history" ||
    fail rule "sup $sup bad $bad put $put $pb audit $a history $h"
}

check_calls() {
  local s ids sam boss want
  s=$(calls sara); http sara GET "/tenants/$T/analytics/calls?limit=100" >/dev/null
  ids=$(jq -r '[.items[].id] | sort | join(",")' "$WORK/out")
  want=$(printf '%s\n' "${CDR[sales]}" "${CDR[direct]}" "${CDR[own]}" | sort | paste -sd,)
  sam=$(calls sam); boss=$(calls boss)
  info "Sara (supervises Sales) $s; Sam (no queue) $sam; an administrator who also supervises $boss"
  [ "$s" = "3 3" ] && [ "$ids" = "$want" ] && [ "$sam" = "0 0" ] && [ "$boss" = "4 4" ] &&
    pass calls "a limited supervisor sees only calls through their queue or answered by its agents; none without a queue; administrators all" ||
    fail calls "sara $s ($ids vs $want), sam $sam, boss $boss"
}

check_live() {
  local c ag qs
  c=$(http sara GET "/tenants/$T/live/snapshot")
  ag=$(jq -r '[.agents[]?.extension] | map(select(. != "1002" and . != "1005")) | length' "$WORK/out")
  qs=$(jq -r --arg s "$SALES" '[.queues[]? | select(.id != $s)] | length' "$WORK/out")
  info "Sara's live snapshot $c: agents outside her queue $ag, other queues $qs ($(jq -c '{agents: [.agents[]?.extension], queues: [.queues[]?.name]}' "$WORK/out"))"
  [ "$c" = 200 ] && [ "$ag" = 0 ] && [ "$qs" = 0 ] &&
    pass live "the live snapshot holds only their queue and its agents" || fail live "status $c agents $ag queues $qs"
}

check_reports() {
  local rp sara boss conv fc sch
  rp=$(reports sara); sara=$(calls_report sara); boss=$(calls_report boss)
  conv=$(http sara POST "/svc/reporting/tenants/$T/reporting/query" '{"metrics": ["conversations"], "period": {"preset": "last_6_months"}}')
  fc=$(http sara GET "/svc/reporting/tenants/$T/reporting/forecast/intraday")
  sch=$(http sara POST "/svc/reporting/tenants/$T/reporting/schedules" '{}')
  info "limited Sara: report catalogue $rp, calls in a report $sara (administrator $boss), conversation figures $conv, whole-company forecast $fc, new schedule $sch"
  [ "$rp" = 200 ] && [ "$sara" = 3 ] && [ "$boss" = 4 ] && [ "$conv" = 422 ] && [ "$fc" = 403 ] && [ "$sch" = 403 ] &&
    pass reports "reports count only a limited supervisor's queue and its agents' calls; conversation figures, schedules and the whole-company forecast refuse" ||
    fail reports "catalogue $rp sara $sara boss $boss conversations $conv forecast $fc schedule $sch"
}

check_intel() {
  local l ids own other ins bins
  l=$(http sara GET "/svc/conv-intel/tenants/$T/conversations?limit=50"); ids=$(jq -r '[.items[]?.call_id] | sort | join(",")' "$WORK/out")
  own=$(http sara GET "/svc/conv-intel/tenants/$T/conversations/p6i-intel-sales/transcript")
  other=$(http sara GET "/svc/conv-intel/tenants/$T/conversations/p6i-intel-support/transcript")
  ins=$(http sara GET "/svc/conv-intel/tenants/$T/insights/overview"); bins=$(http boss GET "/svc/conv-intel/tenants/$T/insights/overview")
  info "limited Sara: conversations $l [$ids], Sales transcript $own, Support transcript $other, insights $ins (administrator $bins)"
  [ "$l" = 200 ] && [ "$ids" = p6i-intel-sales ] && [ "$own" = 200 ] && [ "$other" = 404 ] && [ "$ins" = 403 ] && [ "$bins" = 200 ] &&
    pass intel "call intelligence shows only their queue's conversations (others 404); company-wide insights refuse them" ||
    fail intel "list $l [$ids] own $own other $other insights $ins boss $bins"
}

check_coaching() {
  local m mt bm ppl
  m=$(http sara GET "/tenants/$T/coaching/moments?status=all"); mt=$(jq -r '[.items[]?.title] | sort | join(",")' "$WORK/out")
  http boss GET "/tenants/$T/coaching/moments?status=all" >/dev/null; bm=$(jq -r '.items | length' "$WORK/out")
  http sara GET "/tenants/$T/coaching/people" >/dev/null; ppl=$(jq -r '[.items[]?.extension] | sort | join(",")' "$WORK/out")
  info "limited Sara: coaching moments $m [$mt] (administrator sees $bm), people to coach [$ppl]"
  [ "$m" = 200 ] && [ "$mt" = "Sales moment" ] && [ "$bm" = 2 ] && [ "$ppl" = "1002,1005" ] &&
    pass coaching "a limited supervisor coaches only their team (moments of their queue and agents; people: their agents)" ||
    fail coaching "moments $m [$mt] boss $bm people [$ppl]"
}

check_recordings() {
  local l ids other oid bl
  l=$(http sara GET "/svc/recordings/tenants/$T/recordings?limit=50"); ids=$(jq -r '[.items[]?.call_id] | sort | join(",")' "$WORK/out")
  oid=$(q "SELECT id FROM rec_recordings WHERE tenant_id = '$T' AND call_id = 'p6i-rec-support'")
  other=$(http sara GET "/svc/recordings/tenants/$T/recordings/$oid")
  http boss GET "/svc/recordings/tenants/$T/recordings?limit=50" >/dev/null; bl=$(jq -r '.items | length' "$WORK/out")
  info "limited Sara: recordings $l [$ids], Support recording $other; administrator sees $bl"
  [ "$l" = 200 ] && [ "$ids" = p6i-rec-sales ] && [ "$other" = 404 ] && [ "$bl" = 2 ] &&
    pass recordings "the recordings service shows only their queue's and agents' recordings (others 404)" ||
    fail recordings "list $l [$ids] other $other boss $bl"
}

check_inbox() {
  local l subj other oid sv bl
  l=$(http sara GET "/svc/channels/tenants/$T/inbox?view=all&limit=50"); subj=$(jq -r '[.items[]?.subject] | sort | join(",")' "$WORK/out")
  oid=$(q "SELECT id FROM chn_conversations WHERE tenant_id = '$T' AND subject = 'p6i support chat'")
  other=$(http sara GET "/svc/channels/tenants/$T/conversations/$oid")
  sv=$(http sara GET "/svc/channels/tenants/$T/surveys")
  http boss GET "/svc/channels/tenants/$T/conversations?limit=50" >/dev/null; bl=$(jq -r '.items | length' "$WORK/out")
  info "limited Sara: inbox $l [$subj], Support conversation $other, surveys $sv; administrator sees $bl"
  [ "$l" = 200 ] && [ "$subj" = "p6i sales chat" ] && [ "$other" = 404 ] && [ "$sv" = 403 ] && [ "$bl" = 2 ] &&
    pass inbox "the messaging inbox shows only their queue's conversations (others 404); company-wide surveys refuse them" ||
    fail inbox "inbox $l [$subj] other $other surveys $sv boss $bl"
}

check_refused() {
  local ask rec bossrp askscope why
  ask=$(http sara POST "/tenants/$T/ask" '{"question": "How many calls today?"}'); askscope=$(jq -r '.scope // "-"' "$WORK/out")
  http sara POST "/tenants/$T/ask" '{"question": "Why are customers calling about refunds?"}' >/dev/null; why=$(jq -r '.kind' "$WORK/out")
  rec=$(http sara GET "/tenants/$T/cdrs/${CDR[support]}/recording"); local own; own=$(http sara GET "/tenants/$T/cdrs/${CDR[sales]}/recording")
  bossrp=$(reports boss)
  info "limited Sara: ask $ask ($askscope), why-question $why, Support recording $rec, Sales recording $own (no file on disk); administrator's reports $bossrp"
  [ "$ask" = 200 ] && [ "$askscope" = own_queues ] && [ "$why" = refused ] && [ "$rec" = 403 ] && [ "$own" != 403 ] && [ "$bossrp" = 200 ] &&
    pass refused "Ask answers a limited supervisor's number questions from their queues and refuses why-questions; recordings outside their queue are 403" ||
    fail refused "ask $ask/$askscope why $why rec $rec own $own boss $bossrp"
}

check_report() {
  local c sees
  c=$(http admin GET "/tenants/$T/access-report")
  sees=$(jq -c '[.people[] | {(.display_name | sub("Scope "; "")): .sees}] | add' "$WORK/out")
  info "access report $c: $sees"
  [ "$c" = 200 ] && [ "$sees" = '{"admin":"company","bob":"company","boss":"company","sam":"own_queues","sara":"own_queues"}' ] &&
    pass report "the access report marks the limited supervisors" || fail report "$c $sees"
}

check_back() {
  local put s rp co
  put=$(http admin PUT "/tenants/$T/access-policy" '{"supervisors_see": "company"}')
  s=$(calls sara); rp=$(reports sara); co=$(http sara GET "/tenants/$T/coaching/moments")
  info "back to the whole company $put: Sara's calls $s, reports $rp, coaching $co"
  [ "$put" = 200 ] && [ "$s" = "4 4" ] && [ "$rp" = 200 ] && [ "$co" = 200 ] &&
    pass back "back to the whole company: everything returns at the next request" || fail back "put $put calls $s reports $rp coaching $co"
}

for c in "${CHECKS[@]}"; do
  case $c in
    defaults) check_defaults ;; rule) check_rule ;; calls) check_calls ;; live) check_live ;;
    reports) check_reports ;; intel) check_intel ;; coaching) check_coaching ;; recordings) check_recordings ;; inbox) check_inbox ;; refused) check_refused ;; report) check_report ;; back) check_back ;;
    *) fail "$c" "unknown check" ;;
  esac
done

echo
echo "===== PHASE 6i SUMMARY ====="
for s in "${SUMMARY[@]}"; do echo "$s"; done
n=0; for s in "${SUMMARY[@]}"; do [[ $s == PASS* ]] && n=$((n + 1)); done
[ $FAILED = 0 ] && echo "RESULT: ALL PASS (${n}/${#SUMMARY[@]})" || { echo "RESULT: FAILURES (${n}/${#SUMMARY[@]} passed)"; exit 1; }
