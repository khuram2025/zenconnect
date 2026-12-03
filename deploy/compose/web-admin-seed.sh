#!/usr/bin/env bash
# Dev seed for the web console (idempotent): signs in as the bootstrap platform admin and creates, for
# tenant acme.local, a tenant admin and two agents linked to extensions 1001 and 1002. Generated
# passwords go to secrets/web-admin-logins.txt (600, git-ignored), never to the terminal.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
set -a; . ./.env; set +a
ZC_BOOTSTRAP_ADMIN_EMAIL=$(sed -n "s/^ZC_BOOTSTRAP_ADMIN_EMAIL=//p" secrets/web-admin.env)
ZC_BOOTSTRAP_ADMIN_PASSWORD=$(sed -n "s/^ZC_BOOTSTRAP_ADMIN_PASSWORD=//p" secrets/web-admin.env)
DC=(docker compose -f docker-compose.yml)
BASE="https://$SIP_IP:9443/api/v1"
LOGINS=secrets/web-admin-logins.txt
JAR=$(mktemp); trap 'rm -f "$JAR" "$JAR.out"' EXIT
admin_sql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX -c "$1"; }
api() {  # method path [json] -> body (HTTP status in $CODE)
  CODE=$(curl -s --cacert certs/ca.crt -b "$JAR" -c "$JAR" -o "$JAR.out" -w '%{http_code}' -X "$1" \
    -H 'Content-Type: application/json' -H 'X-Requested-With: zenconnect' ${3:+--data-binary @-} "$BASE$2" <<<"${3:-}")
  cat "$JAR.out"
}

for i in $(seq 1 60); do curl -sf --cacert certs/ca.crt "https://$SIP_IP:9443/healthz" >/dev/null && break; sleep 1; done
login=$(jq -nc --arg e "$ZC_BOOTSTRAP_ADMIN_EMAIL" --arg p "$ZC_BOOTSTRAP_ADMIN_PASSWORD" '{email: $e, password: $p}')
api POST /auth/login "$login" >/dev/null
[ "$CODE" = 200 ] || { echo "web-admin-seed: platform admin sign-in failed (HTTP $CODE)" >&2; exit 1; }

TA=$(admin_sql "SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
users=$(api GET "/tenants/$TA/users")
record() {  # email roles_json password [extension]
  printf '%-34s %-24s %s%s\n' "acme ${2//[\[\]\"]/}" "$1" "$3" "${4:+   (extension $4)}" >> "$LOGINS"
}
seed() {  # email name roles_json [extension]
  local id out
  id=$(jq -r --arg e "$1" '(.items // .)[]? | select(.email == $e) | .id' <<<"$users")
  if [ -n "$id" ]; then
    grep -q " $1 " "$LOGINS" 2>/dev/null && return 0
    # exists but its password is not on file: issue a new one
    out=$(api POST "/tenants/$TA/users/$id/reset_password" '{}')
    [ "$CODE" = 200 ] || { echo "web-admin-seed: password reset for $1 failed (HTTP $CODE)" >&2; return 1; }
    record "$1" "$3" "$(jq -r .initial_password <<<"$out")" "${4:-}"
    echo "web-admin-seed: new password for $1 (in $LOGINS)"
    return 0
  fi
  local sid=null
  [ -n "${4:-}" ] && sid="\"$(admin_sql "SELECT id FROM sip_subscribers WHERE username = '$4' AND domain = 'acme.local'")\""
  out=$(api POST "/tenants/$TA/users" "{\"email\":\"$1\",\"display_name\":\"$2\",\"roles\":$3,\"sip_subscriber_id\":$sid}")
  # never echo the body: it carries the generated password
  case "$CODE" in 200|201) ;; *) echo "web-admin-seed: creating $1 failed (HTTP $CODE): $(jq -r '.title // "unexpected reply"' <<<"$out" 2>/dev/null)" >&2; return 1;; esac
  record "$1" "$3" "$(jq -r .initial_password <<<"$out")" "${4:-}"
  echo "web-admin-seed: created $1 (password in $LOGINS)"
}
seed admin@acme.local "Acme admin" '["tenant_admin","supervisor"]'
seed alice@acme.local "Alice (1001)" '["agent"]' 1001
seed bob@acme.local "Bob (1002)" '["agent"]' 1002
chmod 600 "$LOGINS"
