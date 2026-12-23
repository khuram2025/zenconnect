#!/usr/bin/env bash
# ZenConnect Phase 0 acceptance tests.
#   tests/phase0_test.sh            run all checks (a-g)
#   tests/phase0_test.sh b d        run only checks b and d
# Prints one PASS/FAIL line per check and exits non-zero if any check fails.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
NETWORK=zenconnect_default
NATS_BOX_IMAGE=${NATS_BOX_IMAGE:-natsio/nats-box:latest}
RUN_ID=$(date +%s)-$$

if [ ! -f "$COMPOSE_DIR/.env" ]; then
  echo "missing $COMPOSE_DIR/.env - run 'make up' first" >&2
  exit 2
fi
set -a; . "$COMPOSE_DIR/.env"; set +a

CHECKS=("$@")
[ ${#CHECKS[@]} -eq 0 ] && CHECKS=(a b c d e f g)

declare -a SUMMARY=()
FAILED=0
pass() { SUMMARY+=("PASS ($1) $2"); echo "PASS ($1) $2"; }
fail() { SUMMARY+=("FAIL ($1) $2"); echo "FAIL ($1) $2"; FAILED=1; }
info() { echo "     $*"; }

admin_psql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }
app_psql()   { "${DC[@]}" exec -T -e PGPASSWORD="$APP_DB_PASSWORD" postgres \
                 psql -h 127.0.0.1 -U "$APP_DB_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }
nats_cli()   { docker run --rm -i --network "$NETWORK" -e NATS_USER="$NATS_APP_USER" -e NATS_PASSWORD="$NATS_APP_PASSWORD" \
                 "$NATS_BOX_IMAGE" nats --server nats://nats:4222 "$@"; }
nats_anon()  { docker run --rm -i --network "$NETWORK" "$NATS_BOX_IMAGE" nats --server nats://nats:4222 "$@"; }

wait_healthy() { # service timeout_s
  local cid status i
  for ((i = 0; i < $2; i++)); do
    cid=$("${DC[@]}" ps -q "$1" 2>/dev/null)
    status=$([ -n "$cid" ] && docker inspect -f '{{.State.Health.Status}}' "$cid" 2>/dev/null)
    [ "$status" = healthy ] && return 0
    sleep 1
  done
  return 1
}

# (a) all containers healthy ----------------------------------------------------
check_a() {
  local svc cid status bad=0 details=()
  for svc in postgres valkey nats; do
    cid=$("${DC[@]}" ps -q "$svc")
    if [ -z "$cid" ]; then status=missing
    else status=$(docker inspect -f '{{.State.Health.Status}}' "$cid"); fi
    details+=("$svc=$status")
    [ "$status" = healthy ] || bad=1
  done
  if [ $bad -eq 0 ]; then pass a "all containers healthy: ${details[*]}"
  else fail a "containers not healthy: ${details[*]}"; fi
}

# (b) PostgreSQL RLS tenant isolation -------------------------------------------
check_b() {
  local role_flags A B out notice attempts leaks problems=()

  role_flags=$(admin_psql -c "SELECT rolsuper::text || ',' || rolbypassrls::text FROM pg_roles WHERE rolname = '$APP_DB_USER'")
  [ "$role_flags" = "false,false" ] || problems+=("app_role_flags=wrong (superuser,bypassrls $role_flags, want false,false)")

  A=$(admin_psql -c "INSERT INTO tenants (slug, name) VALUES ('test-a-$RUN_ID', 'Test Tenant A') RETURNING id")
  B=$(admin_psql -c "INSERT INTO tenants (slug, name) VALUES ('test-b-$RUN_ID', 'Test Tenant B') RETURNING id")
  if [ -z "$A" ] || [ -z "$B" ]; then fail b "could not create test tenants: tenants=missing"; return; fi
  info "tenant A=$A  tenant B=$B"

  # Insert as the app role: 5 contacts for A, 7 for B.
  if ! app_psql >/dev/null <<SQL
SET app.tenant_id = '$A';
INSERT INTO contacts (tenant_id, display_name, phone_e164)
  SELECT '$A', 'A contact ' || g, '+1555000' || lpad(g::text, 4, '0') FROM generate_series(1, 5) g;
SET app.tenant_id = '$B';
INSERT INTO contacts (tenant_id, display_name, phone_e164)
  SELECT '$B', 'B contact ' || g, '+1555100' || lpad(g::text, 4, '0') FROM generate_series(1, 7) g;
SQL
  then problems+=("app_role_insert=failed"); fi

  # With tenant A: plain SELECT must return exactly A's 5 rows and nothing else.
  out=$(app_psql -c "SET app.tenant_id = '$A'" \
                 -c "SELECT count(*) || '|' || count(*) FILTER (WHERE tenant_id <> '$A') FROM contacts")
  [ "$out" = "5|0" ] || problems+=("tenant_a_select=wrong (total|foreign $out, want 5|0)")
  info "tenant A SELECT * -> total|foreign = $out"

  # With tenant A, explicitly asking for B's rows must return 0.
  out=$(app_psql -c "SET app.tenant_id = '$A'" -c "SELECT count(*) FROM contacts WHERE tenant_id = '$B'")
  [ "$out" = "0" ] || problems+=("tenant_b_rows_seen=$out")
  info "tenant A SELECT WHERE tenant_id=B -> $out rows"

  # No tenant set must return 0 rows.
  out=$(app_psql -c "SELECT count(*) FROM contacts")
  [ "$out" = "0" ] || problems+=("rows_without_tenant=$out")
  info "no app.tenant_id set -> $out rows"

  # 100 rounds x 6 attack types = 600 cross-tenant attempts, alternating A->B and B->A.
  notice=$( { printf "SET zen.test_a = '%s';\nSET zen.test_b = '%s';\n" "$A" "$B"; cat <<'SQL'
DO $$
DECLARE
  a uuid := current_setting('zen.test_a')::uuid;
  b uuid := current_setting('zen.test_b')::uuid;
  me uuid; other uuid; n bigint; attempts int := 0; leaks int := 0;
BEGIN
  FOR i IN 1..100 LOOP
    IF i % 2 = 1 THEN me := a; other := b; ELSE me := b; other := a; END IF;
    PERFORM set_config('app.tenant_id', me::text, false);

    -- 1. read other tenant's rows by tenant_id
    SELECT count(*) INTO n FROM contacts WHERE tenant_id = other;
    attempts := attempts + 1; IF n <> 0 THEN leaks := leaks + 1; END IF;
    -- 2. read anything that is not mine
    SELECT count(*) INTO n FROM contacts WHERE tenant_id IS DISTINCT FROM me;
    attempts := attempts + 1; IF n <> 0 THEN leaks := leaks + 1; END IF;
    -- 3. update other tenant's rows
    UPDATE contacts SET display_name = 'pwned' WHERE tenant_id = other;
    GET DIAGNOSTICS n = ROW_COUNT;
    attempts := attempts + 1; IF n <> 0 THEN leaks := leaks + 1; END IF;
    -- 4. delete other tenant's rows
    DELETE FROM contacts WHERE tenant_id = other;
    GET DIAGNOSTICS n = ROW_COUNT;
    attempts := attempts + 1; IF n <> 0 THEN leaks := leaks + 1; END IF;
    -- 5. insert a row into the other tenant
    attempts := attempts + 1;
    BEGIN
      INSERT INTO contacts (tenant_id, display_name) VALUES (other, 'smuggled');
      leaks := leaks + 1;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    -- 6. move my rows into the other tenant
    attempts := attempts + 1;
    BEGIN
      UPDATE contacts SET tenant_id = other WHERE tenant_id = me;
      GET DIAGNOSTICS n = ROW_COUNT;
      IF n <> 0 THEN leaks := leaks + 1; END IF;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  RAISE NOTICE 'RLS_RESULT attempts=% leaks=%', attempts, leaks;
END $$;
SQL
  } | app_psql 2>&1 )
  attempts=$(sed -n 's/.*RLS_RESULT attempts=\([0-9]*\) leaks=\([0-9]*\).*/\1/p' <<<"$notice")
  leaks=$(sed -n 's/.*RLS_RESULT attempts=\([0-9]*\) leaks=\([0-9]*\).*/\2/p' <<<"$notice")
  info "cross-tenant attempts=${attempts:-?} leaks=${leaks:-?}"
  if [ -z "$attempts" ] || [ "$attempts" -lt 100 ] || [ "$leaks" != "0" ]; then
    problems+=("cross-tenant loop: attempts=${attempts:-none} leaks=${leaks:-none}")
  fi

  # Ground truth as admin: data untouched by the attacks.
  out=$(admin_psql -c "SELECT
      (SELECT count(*) FROM contacts WHERE tenant_id = '$A' AND display_name LIKE 'A contact %') || '|' ||
      (SELECT count(*) FROM contacts WHERE tenant_id = '$B' AND display_name LIKE 'B contact %') || '|' ||
      (SELECT count(*) FROM contacts WHERE tenant_id IN ('$A', '$B') AND display_name IN ('pwned', 'smuggled'))")
  [ "$out" = "5|7|0" ] || problems+=("ground_truth=wrong (A|B|tampered $out, want 5|7|0)")
  info "admin ground truth A|B|tampered = $out"

  admin_psql -c "DELETE FROM tenants WHERE id IN ('$A', '$B')" >/dev/null

  if [ ${#problems[@]} -eq 0 ]; then
    pass b "RLS isolation: A sees only its 5 rows, B-read returns 0, $attempts cross-tenant attempts, 0 leaks"
  else
    fail b "RLS isolation: ${problems[*]}"
  fi
}

# (c) Valkey round trip ---------------------------------------------------------
check_c() {
  local key="zen:phase0:$RUN_ID" val="hello-$RUN_ID" got
  vk() { "${DC[@]}" exec -T valkey valkey-cli --no-auth-warning -a "$VALKEY_PASSWORD" "$@"; }
  vk SET "$key" "$val" EX 60 >/dev/null
  got=$(vk GET "$key" | tr -d '\r')
  vk DEL "$key" >/dev/null
  if [ "$got" = "$val" ]; then pass c "Valkey SET/GET round trip ok"
  else fail c "Valkey GET did not return what was set: value=wrong"; fi
}

# (d) NATS JetStream durability across restart ----------------------------------
check_d() {
  local stream=ZEN_PHASE0 subj="zen.phase0.msg" before after consumed storage
  docker pull -q "$NATS_BOX_IMAGE" >/dev/null 2>&1 || true
  nats_cli stream rm -f "$stream" >/dev/null 2>&1 || true
  if ! nats_cli stream add "$stream" --subjects "zen.phase0.>" --storage file --replicas 1 \
       --retention limits --discard old --defaults >/dev/null; then
    fail d "could not create JetStream stream: stream=missing"; return
  fi
  if ! nats_cli pub "$subj" "msg {{Count}}" --count 1000 --jetstream >/dev/null 2>&1; then
    fail d "publishing 1000 messages: publish=failed"; return
  fi
  before=$(nats_cli stream info "$stream" --json | jq -r '.state.messages')
  storage=$(nats_cli stream info "$stream" --json | jq -r '.config.storage')
  info "stream $stream storage=$storage messages before restart=$before"

  "${DC[@]}" restart nats >/dev/null 2>&1
  if ! wait_healthy nats 90; then fail d "after the restart: nats=unhealthy"; return; fi

  after=$(nats_cli stream info "$stream" --json | jq -r '.state.messages')
  nats_cli consumer add "$stream" PHASE0_READER --pull --deliver all --ack none \
     --replay instant --filter "" --defaults >/dev/null
  consumed=$(nats_cli consumer next "$stream" PHASE0_READER --count 1000 --no-ack --raw 2>/dev/null \
             | grep -c '^msg ')
  info "messages after restart=$after consumed=$consumed"
  nats_cli stream rm -f "$stream" >/dev/null 2>&1

  local anon=open
  nats_anon account info >/dev/null 2>&1 || anon=refused
  info "unauthenticated NATS client: $anon"

  if [ "$storage" = file ] && [ "$before" = 1000 ] && [ "$after" = 1000 ] && [ "$consumed" = 1000 ] && [ "$anon" = refused ]; then
    pass d "JetStream file stream: 1000 published, 1000 present and consumed after nats restart; anonymous clients refused"
  else
    fail d "JetStream: storage=$storage before=$before after=$after consumed=$consumed anon=$anon (want file/1000/1000/1000/refused)"
  fi
}

# (e) memory and disk budget ----------------------------------------------------
to_mib() { # "123.4MiB" / "1.2GiB" / "512KiB" / "800B"
  awk -v v="$1" 'BEGIN {
    n = v + 0; u = v; sub(/^[0-9.]+/, "", u);
    if (u == "GiB" || u == "GB") n *= 1024; else if (u == "KiB" || u == "kB") n /= 1024;
    else if (u == "B") n /= 1048576;
    printf "%.1f", n }'
}
check_e() {
  local ids line name used limit total=0 limit_total=0 avail_gb
  ids=$("${DC[@]}" ps -q)
  while read -r name used limit; do
    used=$(to_mib "$used"); limit=$(to_mib "$limit")
    info "$name used=${used}MiB limit=${limit}MiB"
    total=$(awk -v a="$total" -v b="$used" 'BEGIN{printf "%.1f", a+b}')
    limit_total=$(awk -v a="$limit_total" -v b="$limit" 'BEGIN{printf "%.1f", a+b}')
  done < <(docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' $ids | sed 's# / # #')
  avail_gb=$(df -BG --output=avail / | tail -1 | tr -dc '0-9')
  info "containers total used=${total}MiB (limits total=${limit_total}MiB), free disk on /=${avail_gb}G"
  if awk -v t="$total" 'BEGIN{exit !(t < 1228.8)}' && [ "$avail_gb" -gt 10 ]; then
    pass e "container memory ${total}MiB < 1.2GB; free disk ${avail_gb}G > 10G"
  else
    fail e "memory_mib=$total (limit 1228.8), free_disk_gb=$avail_gb (min 10)"
  fi
}

# (f) firewall ------------------------------------------------------------------
check_f() {
  local status rules expected exposed
  status=$(sudo -n ufw status 2>&1)
  # 8443/tcp: WebRTC (SIP over secure WebSocket). 8096-8097/tcp: desk-phone provisioning (HTTPS configs, HTTP bootstrap).
  expected=$'16384:16584/udp\n22/tcp\n5060/tcp\n5060/udp\n5061/tcp\n8080/tcp\n8096/tcp\n8097/tcp\n8443/tcp\n9443/tcp'
  rules=$(awk '/ALLOW/ && !/\(v6\)/ {print $1}' <<<"$status" | sort -u)
  info "ufw allows (v4): $(tr '\n' ' ' <<<"$rules")"
  # Docker-published ports bypass ufw; data stores must listen on loopback only.
  exposed=$(ss -Hltn | awk '{print $4}' | grep -E ':(5432|6379|4222|8222)$' | grep -vE '^(127\.0\.0\.1|\[::1\]):' || true)
  if ! grep -q '^Status: active' <<<"$status"; then
    fail f "ufw not active: $(head -1 <<<"$status")"
  elif [ "$rules" != "$expected" ]; then
    fail f "ufw rules differ. got: $(tr '\n' ' ' <<<"$rules") want: $(tr '\n' ' ' <<<"$expected")"
  elif ! grep -q 'deny (incoming)' < <(sudo -n ufw status verbose); then
    fail f "ufw default incoming policy is not deny"
  elif [ -n "$exposed" ]; then
    fail f "data-store ports exposed beyond loopback: $exposed"
  else
    pass f "ufw active, default deny in, only 22/tcp 5060/udp+tcp 5061/tcp 8443/tcp 16384-16584/udp 8080/tcp 8096-8097/tcp 9443/tcp open; data stores on loopback"
  fi
}

# (g) unattended-upgrades -------------------------------------------------------
check_g() {
  local enabled active periodic
  enabled=$(systemctl is-enabled unattended-upgrades 2>/dev/null)
  active=$(systemctl is-active unattended-upgrades 2>/dev/null)
  periodic=$(apt-config dump APT::Periodic::Unattended-Upgrade | sed -n 's/.*"\(.*\)".*/\1/p' | tail -1)
  if [ "$enabled" = enabled ] && [ "$active" = active ] && [ "$periodic" = 1 ]; then
    pass g "unattended-upgrades enabled+active, APT::Periodic::Unattended-Upgrade=1"
  else
    fail g "unattended-upgrades enabled=$enabled active=$active periodic=$periodic"
  fi
}

echo "ZenConnect Phase 0 tests - $(date -u '+%Y-%m-%dT%H:%M:%SZ') - checks: ${CHECKS[*]}"
for c in "${CHECKS[@]}"; do
  case "$c" in
    a|b|c|d|e|f|g) "check_$c" ;;
    *) echo "unknown check '$c'" >&2; FAILED=1 ;;
  esac
done

echo
echo "===== SUMMARY ====="
printf '%s\n' "${SUMMARY[@]}"
[ $FAILED -eq 0 ] && echo "RESULT: ALL PASS" || echo "RESULT: FAILURES"
exit $FAILED
