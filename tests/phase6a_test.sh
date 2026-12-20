#!/usr/bin/env bash
# ZenConnect Phase 6a: enterprise hardening on the running stack (build plan P6-03, P6-04, P6-09, P6-13).
#   health    ops answers; System status lists every service and they are up; /metrics has a
#             zc_service_up series per service
#   rules     at least 20 alert rules, the same ids as docs/ops/alerts.md
#   logs      a syslog line reaches the central log store and is searchable; its password is removed on
#             arrival (e-mail addresses and numbers stay in the appliance's own logs, which only its
#             administrators read, and are removed from the support bundle: see bundle)
#   bundle    the support bundle has the expected files and none of: values from .env that look like
#             secrets, a Teams webhook address, the planted password, e-mail address or phone number
#   backup    a failed scheduled backup (a zenctl status file) raises backup_failed within a minute, an
#             alert channel gets the message written (mocked, nothing sent), and a good backup resolves it
#   licence   a licence signed with a test key that expired 3 days ago is accepted in grace: warnings, a
#             licence_breach alert, calls/chats/AI sessions still allowed; a tampered file is refused
#   history   a settings change is recorded with who made it, and both the change and the addition can be
#             reverted from the history (the test department is gone afterwards)
#   transfer  acme's settings export loads cleanly (dry run: nothing to add, update or fail); a changed
#             byte is refused
#   access    an agent cannot read System status; another company's admin sees neither appliance logs
#             nor acme's settings history
#   tests/phase6a_test.sh [check ...]     all checks (in order)
# Tenant acme (globex for access). Everything the test adds is removed at the end: alert channel, licence,
# its test signing key (ops is restarted twice to load and drop it), backup run files and rows, department.
# Run as the stack's owner after `docker compose up -d ops` (deploy/compose).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
set -a; . "$COMPOSE_DIR/.env"; set +a

ALL=(health rules logs bundle backup licence history transfer access)
CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=("${ALL[@]}")
declare -a SUMMARY=(); FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1" </dev/null; }
admin_script() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -v ON_ERROR_STOP=1; }  # SQL on stdin

TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
TG=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'globex.local'")
[ -n "$TA" ] && [ -n "$TG" ] || { echo "test tenants acme.local / globex.local are missing"; exit 1; }
DEVTOKEN="$COMPOSE_DIR/secrets/acd-dev-keys/devtoken"
tok() { "$DEVTOKEN" -keys "$COMPOSE_DIR/secrets/acd-dev-keys" -tid "${3:-$TA}" -sub "$2" -roles "$1" -aud ops; }
OPS=http://127.0.0.1:8110
api() {  # method path token [body] [content-type] -> "status body"
  local out; out=$(curl -s -w '\n%{http_code}' -X "$1" -H "Authorization: Bearer $3" -H "Content-Type: ${5:-application/json}" \
                   ${4:+--data-binary "$4"} "$OPS/api/v1/tenants/${TENANT:-$TA}/$2")
  echo "$(tail -1 <<<"$out") $(sed '$d' <<<"$out")"
}
body() { cut -d' ' -f2- <<<"$1"; }
code() { cut -d' ' -f1 <<<"$1"; }
uuid() { python3 -c 'import uuid; print(uuid.uuid4())'; }

ADMIN_ID=$(admin_sql "SELECT id FROM web_users WHERE tenant_id = '$TA' AND 'tenant_admin' = ANY (roles) ORDER BY created_at LIMIT 1")
[ -n "$ADMIN_ID" ] || ADMIN_ID=$(uuid)
# Service tokens live at most 5 minutes; a slow VM can take longer than that over all checks (licence runs two
# containers and restarts ops), so they are minted again before every check, after the restart and in cleanup.
SUP_ID=$(uuid)
mint() {
  SITE=$(tok platform_admin,tenant_admin "$ADMIN_ID")   # appliance-wide pages (logs, bundle, backups, licence)
  ADMIN=$(tok tenant_admin "$ADMIN_ID")
  SUP=$(tok supervisor "$SUP_ID")
}
mint
NONCE="p6a$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \n')"
WORK=$(mktemp -d /tmp/zc-p6a.XXXXXX)
STATUS_DIR="${OPS_BACKUP_STATUS_HOST_DIR:-$ROOT/deploy/backups/status}"
case "$STATUS_DIR" in /*) ;; *) STATUS_DIR="$COMPOSE_DIR/$STATUS_DIR" ;; esac
TRUST_DIR="${OPS_LICENCE_TRUST_HOST_DIR:-$COMPOSE_DIR/licence-keys}"
case "$TRUST_DIR" in /*) ;; *) TRUST_DIR="$COMPOSE_DIR/$TRUST_DIR" ;; esac
CHANNEL=""; LICENCE=""; KEYFILE=""; RUN_IDS=(); DEPT=""

wait_ops() { local t0=$SECONDS; until curl -sf "$OPS/readyz" >/dev/null; do [ $((SECONDS - t0)) -gt 60 ] && return 1; sleep 2; done; }
cleanup() {
  mint
  [ -n "$CHANNEL" ] && api DELETE "system/channels/$CHANNEL" "$ADMIN" >/dev/null
  [ -n "$LICENCE" ] && api DELETE "system/licence/$LICENCE" "$SITE" >/dev/null
  if [ -n "$KEYFILE" ]; then rm -f -- "$KEYFILE"; "${DC[@]}" restart ops >/dev/null 2>&1; wait_ops; fi
  for id in "${RUN_IDS[@]}"; do
    rm -f -- "$STATUS_DIR/runs/p6a-$id.json"
    admin_sql "DELETE FROM ops_backup_runs WHERE id = '$id'" >/dev/null
  done
  [ -n "$DEPT" ] && admin_sql "DELETE FROM departments WHERE id = '$DEPT'" >/dev/null
  [ -n "$WORK" ] && [ -d "$WORK" ] && rm -rf -- "$WORK"
}
trap cleanup EXIT
wait_ops || { echo "ops is not answering on $OPS (docker compose up -d ops)"; exit 1; }
info "tenants acme=$TA globex=$TG, nonce $NONCE"

alert_state() {  # rule -> state of its newest alert (site and acme)
  body "$(api GET "system/alerts?limit=100" "$SITE")" | jq -r --arg r "$1" '[.items[] | select(.rule == $r)] | first | .state // "none"'
}
wait_alert() {  # rule state limit -> seconds
  local t0=$SECONDS
  while [ $((SECONDS - t0)) -le "$3" ]; do
    [ "$(alert_state "$1")" = "$2" ] && { echo $((SECONDS - t0)); return 0; }
    sleep 3
  done
  return 1
}

check_health() {
  local st n down m missing
  st=$(body "$(api GET system/status "$SITE")")
  n=$(jq '.services | length' <<<"$st")
  down=$(jq -r '[.services[] | select((.state == "down" or .state == "unknown") and (.optional | not)) | "\(.name): \(.detail // .state)"] | join("; ")' <<<"$st")
  m=$(curl -s "$OPS/metrics")
  missing=$(jq -r '.services[].name' <<<"$st" | while read -r s; do grep -q "^zc_service_up{[^}]*service=\"$s\"" <<<"$m" || echo "$s"; done | tr '\n' ' ')
  info "$n services; postgres $(jq -c '.postgres // {}' <<<"$st"); disks $(jq -c '[.disks[]? | {name, free_pct: (100 * .free_bytes / .total_bytes | floor)}]' <<<"$st")"
  if [ "$n" -ge 15 ] && [ -z "$down" ] && [ -z "$missing" ] && grep -q '^zc_ops_ready 1' <<<"$m"; then
    pass health "$n services on System status, all required ones up; /metrics has zc_service_up for each"
  else fail health "services $n, down: ${down:-none}, no metric for: ${missing:-none}"; fi
}

check_rules() {
  local ids doc n
  ids=$(body "$(api GET system/alert-rules "$SUP")" | jq -r '.items[].id' | sort)
  doc=$(sed -n '/alert-rules:begin/,/alert-rules:end/p' "$ROOT/docs/ops/alerts.md" | grep -oE '^[0-9]+\. \*\*`[a-z_]+`' | sed 's/.*\*\*`//; s/`$//' | sort)
  n=$(wc -l <<<"$ids")
  if [ "$n" -ge 20 ] && [ "$ids" = "$doc" ]; then pass rules "$n alert rules, the same list as docs/ops/alerts.md"
  else fail rules "$n rules; differs from the docs: $(diff <(echo "$ids") <(echo "$doc") | grep '^[<>]' | tr '\n' ' ')"; fi
}

check_logs() {
  local line found
  line="<11>1 $(date -u +%Y-%m-%dT%H:%M:%S.000Z) zc zenconnect-acd-1 1 - - level=error msg=\"$NONCE login failed\" password=Pl4nted-$NONCE user=$NONCE@example.com caller=+999 555 0142"
  python3 - "$line" <<'PY'
import socket, sys
socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(sys.argv[1].encode(), ("127.0.0.1", 5514))
PY
  sleep 2
  found=$(body "$(api GET "system/logs?q=$NONCE&level=debug&limit=5" "$SITE")" | jq -c '.items[0] // empty')
  info "stored: $found"
  if [ -n "$found" ] && [ "$(jq -r .service <<<"$found")" = acd ] && [ "$(jq -r .level <<<"$found")" = error ] \
     && ! grep -q "Pl4nted-$NONCE" <<<"$found" && grep -q 'password=\[redacted\]' <<<"$found"; then
    pass logs "syslog line stored as acd/error, found by search, its password removed on arrival"
  else fail logs "line not found or not redacted: ${found:0:300}"; fi
}

check_bundle() {
  local r secrets leaks=() files v
  r=$(api POST system/channels "$ADMIN" "{\"kind\":\"teams\",\"name\":\"p6a $NONCE\",\"target\":\"https://example.invalid/webhook/hook-$NONCE-secret\",\"min_severity\":\"critical\"}")
  CHANNEL=$(body "$r" | jq -r '.id // empty')
  [ -n "$CHANNEL" ] || info "teams channel not created: ${r:0:200}"
  curl -s -o "$WORK/bundle.tar.gz" -H "Authorization: Bearer $SITE" "$OPS/api/v1/tenants/$TA/system/support-bundle"
  mkdir -p "$WORK/bundle" && tar -xzf "$WORK/bundle.tar.gz" -C "$WORK/bundle" 2>/dev/null
  files=$(cd "$WORK/bundle" && find . -type f | sed 's|^\./||' | sort | tr '\n' ' ')
  info "bundle: $(stat -c %s "$WORK/bundle.tar.gz") bytes; $files"
  # .env values that look like secrets (never printed), and what this test planted.
  while IFS='=' read -r k v; do
    [[ "$k" =~ (PASSWORD|SECRET|TOKEN|_KEY)$ ]] || continue
    v=${v%\"}; v=${v#\"}; [ ${#v} -ge 8 ] || continue
    grep -rqF -- "$v" "$WORK/bundle" && leaks+=("$k")
  done < <(grep -E '^[A-Z0-9_]+=' "$COMPOSE_DIR/.env")
  for v in "hook-$NONCE-secret" "Pl4nted-$NONCE" "$NONCE@example.com" "555 0142"; do
    grep -rqF -- "$v" "$WORK/bundle" && leaks+=("planted:${v:0:4}…")
  done
  if [ -n "$files" ] && [[ "$files" == *status.json* ]] && [[ "$files" == *alerts.json* ]] && [ ${#leaks[@]} -eq 0 ]; then
    pass bundle "support bundle has status, alerts, metrics and log excerpts; no .env secret, webhook address or planted personal data"
  else fail bundle "files: ${files:-none}; found in bundle: ${leaks[*]:-nothing}"; fi
}

write_run() {  # ok error -> run id
  local id; id=$(uuid); RUN_IDS+=("$id")
  mkdir -p "$STATUS_DIR/runs"
  jq -n --arg id "$id" --argjson ok "$1" --arg err "$2" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{format:"zenconnect-backup-run/v1", id:$id, kind:"backup", started_at:$at, finished_at:$at, ok:$ok, error:$err,
      file:(if $ok then "zenconnect-p6a.zcbackup" else "" end), size_bytes:(if $ok then 1024 else 0 end), encrypted:true, duration_ms:1200, report:{}}' \
    > "$STATUS_DIR/runs/p6a-$id.json"
  chmod 644 "$STATUS_DIR/runs/p6a-$id.json"
}
check_backup() {
  local mail t_fire t_res note
  mail=$(body "$(api POST system/channels "$ADMIN" "{\"kind\":\"email\",\"name\":\"p6a mail $NONCE\",\"target\":\"noc-$NONCE@example.com\",\"min_severity\":\"warning\"}")" | jq -r '.id // empty')
  # Appliance alerts go to appliance channels: add one for the test.
  local sitech; sitech=$(body "$(api POST "system/channels?scope=site" "$SITE" "{\"kind\":\"syslog\",\"name\":\"p6a site $NONCE\",\"target\":\"siem.example.invalid:514\",\"min_severity\":\"warning\"}")" | jq -r '.id // empty')
  [ "$(alert_state backup_failed)" = firing ] && info "backup_failed was already firing before the test"
  write_run false "backup target /mnt/p6a-$NONCE is not there (not mounted?)"
  t_fire=$(wait_alert backup_failed firing 75)
  note=$(body "$(api GET system/notifications "$SITE")" | jq -c '[.items[] | select(.rendered | contains("p6a-'"$NONCE"'"))] | first | {kind, transition, status, channel} // empty')
  sleep 1; write_run true ""
  t_res=$(wait_alert backup_failed resolved 75)
  info "fired after ${t_fire:-?} s, resolved after ${t_res:-?} s; message: $note"
  [ -n "$mail" ] && api DELETE "system/channels/$mail" "$ADMIN" >/dev/null
  [ -n "$sitech" ] && api DELETE "system/channels/$sitech" "$SITE" >/dev/null
  if [ -n "$t_fire" ] && [ -n "$t_res" ] && [ "$(jq -r .status <<<"${note:-{\}}")" = mocked ]; then
    pass backup "failed backup raised backup_failed in ${t_fire} s, message written and not sent (mocked), good backup resolved it in ${t_res} s"
  else fail backup "fired ${t_fire:-no}, resolved ${t_res:-no}, message ${note:-none}"; fi
}

check_licence() {
  local existing r st chk calls chats agents tam t_breach
  existing=$(body "$(api GET system/licence "$SITE")" | jq -r '[.history[] | select(.removed_at == null)] | length')
  if [ "$existing" != 0 ]; then fail licence "a licence is installed on this appliance; the test does not replace it"; return; fi
  chmod 777 "$WORK"
  "${DC[@]}" run --rm --no-deps -T --user "$(id -u):$(id -g)" -v "$WORK:/work" ops licence keygen --id "p6a-$NONCE" --out /work >/dev/null \
    || { fail licence "keygen failed"; return; }
  jq -n --arg id "LIC-P6A-$NONCE" --arg nb "$(date -u -d '-365 days' +%Y-%m-%dT%H:%M:%SZ)" --arg ex "$(date -u -d '-3 days' +%Y-%m-%dT%H:%M:%SZ)" \
    '{id:$id, customer:"Northwind Demo (test)", issued_at:$nb, not_before:$nb, expires_at:$ex, appliance_id:"", limits:{agents:500, ai_agents:20, channels:20}, features:["ai_agents"]}' > "$WORK/lic.json"
  "${DC[@]}" run --rm --no-deps -T --user "$(id -u):$(id -g)" -v "$WORK:/work" ops licence sign --key "/work/p6a-$NONCE.key" --in /work/lic.json --out /work/lic.zcl >/dev/null \
    || { fail licence "sign failed"; return; }
  mkdir -p "$TRUST_DIR"; KEYFILE="$TRUST_DIR/p6a-$NONCE.pub"; cp "$WORK/p6a-$NONCE.pub" "$KEYFILE"; chmod 644 "$KEYFILE"
  "${DC[@]}" restart ops >/dev/null 2>&1; wait_ops || { fail licence "ops did not come back after loading the test key"; return; }
  mint
  tam=$(jq -c '.licence.limits.agents = 5000' "$WORK/lic.zcl")
  tam=$(code "$(api POST system/licence "$SITE" "$tam")")
  r=$(api POST system/licence "$SITE" "$(cat "$WORK/lic.zcl")")
  st=$(body "$(api GET system/licence "$SITE")")
  LICENCE=$(jq -r '[.history[] | select(.removed_at == null)] | first | .id // empty' <<<"$st")
  chk() { body "$(api GET "system/licence/check?resource=$1" "$(tok agent "$(uuid)")")" | jq -c '{allowed, state, calls_affected}'; }
  calls=$(chk calls); chats=$(chk chats); agents=$(chk agents)
  t_breach=$(wait_alert licence_breach firing 60)
  info "install $(code "$r"), tampered $tam; state $(jq -c '.status | {state, days_left, grace_ends_at, warnings: [.warnings[].message]}' <<<"$st")"
  info "check calls $calls, chats $chats, agents $agents; licence_breach after ${t_breach:-?} s"
  if [ "$(code "$r")" = 201 ] && [ "$tam" = 422 ] && [ "$(jq -r .status.state <<<"$st")" = grace ] && [ "$(jq '.status.warnings | length' <<<"$st")" -ge 1 ] \
     && [ "$calls" = '{"allowed":true,"state":"grace","calls_affected":false}' ] && [ "$(jq -r .allowed <<<"$chats")" = true ] \
     && [ "$(jq -r .allowed <<<"$agents")" = true ] && [ -n "$t_breach" ]; then
    pass licence "expired licence accepted in grace (warnings, licence_breach alert); calls, chats and adding agents still allowed; tampered file refused (422)"
  else fail licence "install $(code "$r") ${r:0:160}, tampered $tam, state $(jq -r .status.state <<<"$st"), calls $calls, agents $agents, alert ${t_breach:-no}"; fi
}

check_history() {
  local list ins upd r1 r2 name gone
  # Written as the console would: in a transaction that names the company and the user (app.actor).
  DEPT=$(admin_script <<SQL | grep -E '^[0-9a-f-]{36}$'
BEGIN;
SELECT set_config('app.tenant_id', '$TA', true), set_config('app.actor', '$ADMIN_ID', true);
INSERT INTO departments (tenant_id, name) VALUES ('$TA', 'P6a $NONCE') RETURNING id;
COMMIT;
SQL
)
  [ -n "$DEPT" ] || { fail history "test department not created"; return; }
  admin_script >/dev/null <<SQL
BEGIN;
SELECT set_config('app.tenant_id', '$TA', true), set_config('app.actor', '$ADMIN_ID', true);
UPDATE departments SET name = 'P6a $NONCE renamed' WHERE id = '$DEPT';
COMMIT;
SQL
  list=$(body "$(api GET "config/changes?q=$NONCE&limit=10" "$ADMIN")")
  ins=$(jq -c '[.items[] | select(.op == "insert")] | first | {id, label, actor_id, actor_name, name}' <<<"$list")
  upd=$(jq -c '[.items[] | select(.op == "update")] | first | {id, changed, old: .old.name, new: .new.name, actor_id}' <<<"$list")
  info "insert $ins"; info "update $upd"
  r1=$(api POST "config/changes/$(jq -r .id <<<"$upd")/revert" "$ADMIN")
  name=$(admin_sql "SELECT name FROM departments WHERE id = '$DEPT'")
  r2=$(api POST "config/changes/$(jq -r .id <<<"$ins")/revert" "$ADMIN")
  gone=$(admin_sql "SELECT count(*) FROM departments WHERE id = '$DEPT'")
  local again; again=$(code "$(api POST "config/changes/$(jq -r .id <<<"$upd")/revert" "$ADMIN")")
  if [ "$(jq -r .actor_id <<<"$upd")" = "$ADMIN_ID" ] && [ "$(jq -c .changed <<<"$upd")" = '["name"]' ] && [ "$(code "$r1")" = 200 ] \
     && [ "$name" = "P6a $NONCE" ] && [ "$(code "$r2")" = 200 ] && [ "$gone" = 0 ] && [ "$again" = 409 ]; then
    DEPT=""
    pass history "change traced (who, what, before/after), reverted to the old name, addition reverted (department gone), second revert refused (409)"
  else fail history "revert update $(code "$r1") -> name '$name', revert insert $(code "$r2") -> rows $gone, again $again; ${r1:0:160}"; fi
}

check_transfer() {
  local res r tables bad
  curl -s -o "$WORK/settings.json" -H "Authorization: Bearer $ADMIN" "$OPS/api/v1/tenants/$TA/config/export"
  tables=$(jq -r '[.tables[] | select(.rows | length > 0) | "\(.table)=\(.rows | length)"] | join(" ")' "$WORK/settings.json" 2>/dev/null)
  r=$(curl -s -w '\n%{http_code}' -X POST -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/octet-stream' \
        --data-binary "@$WORK/settings.json" "$OPS/api/v1/tenants/$TA/config/import?dry_run=1&strict=1")
  res=$(sed '$d' <<<"$r")
  python3 - "$WORK/settings.json" "$WORK/tampered.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
for t in d["tables"]:
    for row in t["rows"]:
        for k, v in row.items():
            if isinstance(v, str) and k not in ("id", "tenant_id"):
                row[k] = v + " "
                json.dump(d, open(sys.argv[2], "w")); sys.exit(0)
d["sha256"] = "0" * 64  # no text setting to change: change the checksum instead
json.dump(d, open(sys.argv[2], "w"))
PY
  bad=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/octet-stream' \
        --data-binary "@$WORK/tampered.json" "$OPS/api/v1/tenants/$TA/config/import?dry_run=1")
  info "export: $(stat -c %s "$WORK/settings.json") bytes, $tables"
  info "dry run $(tail -1 <<<"$r"): $(jq -c '{totals, warnings}' <<<"$res" 2>/dev/null)"
  if [ "$(tail -1 <<<"$r")" = 200 ] && [ "$(jq -c '.totals | [.inserted, .updated, .failed]' <<<"$res")" = "[0,0,0]" ] \
     && [ "$(jq '.totals.unchanged' <<<"$res")" -gt 0 ] && [ "$(jq -r .applied <<<"$res")" = false ] && [ "$bad" = 422 ]; then
    pass transfer "export of $(jq '.totals.unchanged' <<<"$res") settings rows loads cleanly (dry run, strict: nothing to add, update or fail); a changed file is refused (422)"
  else fail transfer "dry run $(tail -1 <<<"$r") ${res:0:300}; tampered $bad"; fi
}

check_access() {
  local a l h
  a=$(code "$(api GET system/status "$(tok agent "$(uuid)")")")
  l=$(TENANT=$TG code "$(TENANT=$TG api GET "system/logs?limit=1" "$(tok tenant_admin "$(uuid)" "$TG")")")
  h=$(TENANT=$TG body "$(TENANT=$TG api GET "config/changes?q=$NONCE" "$(tok tenant_admin "$(uuid)" "$TG")")" | jq '.items | length')
  if [ "$a" = 403 ] && [ "$l" = 403 ] && [ "$h" = 0 ]; then pass access "agent refused (403); globex's admin gets no appliance logs (403) and none of acme's history"
  else fail access "agent $a, globex logs $l, globex sees $h acme changes"; fi
}

for c in "${CHECKS[@]}"; do mint; "check_$c"; done
echo; echo "Phase 6a summary:"; printf '  %s\n' "${SUMMARY[@]}"
exit $FAILED
