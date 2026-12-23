#!/usr/bin/env bash
# Migration 044 (IVR numbers) checks on the compose Postgres with synthetic tenants only.
#   bash tests/ivr_numbers_db_test.sh
# Needs: postgres up and migrations applied (deploy/compose/migrate.sh). Creates two throwaway tenants
# (zz-ivrnum-*.test) and deletes them at the end. Prints PASS/FAIL per check; exit 1 if any fail.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
DC=(docker compose -f "$COMPOSE_DIR/docker-compose.yml")
set -a; . "$COMPOSE_DIR/.env"; set +a

FAILED=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; FAILED=1; }
admin_psql() { "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX "$@"; }
# runs SQL as zen_app inside tenant $1 (RLS on), returns stdout+stderr
app_sql() {
  local tid=$1; shift
  { echo "SET ROLE zen_app; SELECT set_config('app.tenant_id', '$tid', false) \\g /dev/null"; cat; } \
    | "${DC[@]}" exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -qtAX 2>&1
}
expect_ok()   { local out; out=$(app_sql "$2" <<<"$3"); if [ $? -eq 0 ]; then pass "$1"; else fail "$1: $out"; fi; }
expect_fail() { local out; out=$(app_sql "$2" <<<"$4"); if [ $? -ne 0 ] && grep -q -- "$3" <<<"$out"; then pass "$1"; else fail "$1: expected '$3', got: $out"; fi; }

A=$(python3 -c 'import uuid; print(uuid.uuid4())')
B=$(python3 -c 'import uuid; print(uuid.uuid4())')
FA=$(python3 -c 'import uuid; print(uuid.uuid4())')
FB=$(python3 -c 'import uuid; print(uuid.uuid4())')
cleanup() { admin_psql -c "DELETE FROM tenants WHERE id IN ('$A', '$B')" >/dev/null 2>&1; }
trap cleanup EXIT

# a flow whose menu has recorded no-input and invalid prompts in English and Arabic
FLOW=$(cat <<'JSON'
{"schema_version":"zenconnect.ivr/v1","name":"t","languages":["en","ar"],"default_language":"en","start":"menu",
 "emergency":{"pack":"default","numbers":["112"],"destination":"112"},
 "nodes":[{"id":"menu","type":"collect_dtmf","mode":"menu","prompt":{"audio":{"en":"main-en","ar":"main-ar"}},
  "no_input_prompt":{"audio":{"en":"noinput-en","ar":"noinput-ar"}},"invalid_prompt":{"audio":{"en":"invalid-en","ar":"invalid-ar"}},
  "min_digits":1,"max_digits":1,"timeout_ms":5000,"max_attempts":3,"on_failure":"bye","options":{"1":{"next":"bye"}}},
  {"id":"bye","type":"hangup"}]}
JSON
)
WAV="decode(rpad('52494646', 88, '0'), 'hex')"

admin_psql >/dev/null <<SQL || { echo "FAIL fixture setup"; exit 1; }
BEGIN;
INSERT INTO tenants (id, slug, name, sip_domain) VALUES
  ('$A', 'zz-ivrnum-a-$$', 'IVR numbers test A', 'zz-ivrnum-a-$$.test'),
  ('$B', 'zz-ivrnum-b-$$', 'IVR numbers test B', 'zz-ivrnum-b-$$.test');
INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b)
  VALUES ('$A', '1001', 'zz-ivrnum-a-$$.test', repeat('0', 32), repeat('0', 32));
INSERT INTO tenant_dialing (tenant_id, country_code, emergency_numbers) VALUES ('$A', '971', ARRAY['999', '8099']);
INSERT INTO ivr_flows (id, tenant_id, name, latest_version, created_by)
  VALUES ('$FA', '$A', 'main', 1, 'test'), ('$FB', '$B', 'other', 0, 'test');
INSERT INTO ivr_flow_versions (tenant_id, flow_id, version, definition, validation_ok, created_by)
  VALUES ('$A', '$FA', 1, '$FLOW'::jsonb, true, 'test');
UPDATE ivr_flows SET published_version = 1, published_at = now() WHERE id = '$FA';
INSERT INTO ivr_prompts (tenant_id, name, language, audio, sample_rate, duration_ms, sha256, created_by, updated_by)
SELECT '$A', n, l, $WAV, 8000, 0, repeat('a', 64), 'test', 'test'
  FROM (VALUES ('main-en', 'en'), ('noinput-ar', 'ar'), ('invalid-en', 'en'), ('invalid-ar', 'ar')) v(n, l);
COMMIT;
SQL

echo "tenant A=$A B=$B"

# --- IVR and queue numbers side by side in 8000-8099
expect_ok   "IVR number 8000 inside the queue range" "$A" \
  "INSERT INTO ivr_numbers (tenant_id, number, flow_id, name, created_by, updated_by) VALUES ('$A', '8000', '$FA', 'Main menu', 't', 't');"
expect_ok   "queue 8001 next to IVR 8000" "$A" \
  "INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ('$A', 'sales', 'Sales', '8001');"
expect_ok   "second IVR number 8050 for a submenu in Arabic" "$A" \
  "INSERT INTO ivr_numbers (tenant_id, number, flow_id, start_node, language, created_by, updated_by) VALUES ('$A', '8050', '$FA', 'menu', 'ar', 't', 't');"
expect_ok   "IVR number outside the queue range (5000)" "$A" \
  "INSERT INTO ivr_numbers (tenant_id, number, flow_id, created_by, updated_by) VALUES ('$A', '5000', '$FA', 't', 't');"

# --- one number space
expect_fail "queue cannot take an IVR number" "$A" "already used by a ivr" \
  "INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ('$A', 'support', 'Support', '8000');"
expect_fail "IVR cannot take a queue number" "$A" "already used by a queue" \
  "INSERT INTO ivr_numbers (tenant_id, number, flow_id, created_by, updated_by) VALUES ('$A', '8001', '$FA', 't', 't');"
expect_fail "IVR cannot take an extension" "$A" "already used by a extension" \
  "INSERT INTO ivr_numbers (tenant_id, number, flow_id, created_by, updated_by) VALUES ('$A', '1001', '$FA', 't', 't');"
expect_fail "extension cannot take an IVR number" "$A" "already used by a ivr" \
  "INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b) VALUES ('$A', '5000', 'zz-ivrnum-a-$$.test', repeat('0', 32), repeat('0', 32));"
expect_fail "ring group cannot take an IVR number" "$A" "already used by a ivr" \
  "INSERT INTO ring_groups (tenant_id, name, number) VALUES ('$A', 'g', '5000');"
expect_fail "moving a queue onto an IVR number" "$A" "already used by a ivr" \
  "UPDATE acd_queues SET number = '8050' WHERE tenant_id = '$A' AND number = '8001';"
expect_ok   "updating an IVR row keeps its own number" "$A" \
  "WITH u AS (UPDATE ivr_numbers SET name = 'Main', number = '8000' WHERE number = '8000' RETURNING 1) SELECT 1 / count(*) FROM u;"
expect_ok   "an extension upsert (provision.py style) still works" "$A" \
  "INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b) VALUES ('$A', '1001', 'zz-ivrnum-a-$$.test', repeat('1', 32), repeat('1', 32)) ON CONFLICT (username, domain) DO UPDATE SET ha1 = EXCLUDED.ha1;"
expect_ok   "an IVR number upsert keeps its own number" "$A" \
  "INSERT INTO ivr_numbers (tenant_id, number, flow_id, name, created_by, updated_by) VALUES ('$A', '8000', '$FA', 'Main', 't', 't') ON CONFLICT (tenant_id, number) DO UPDATE SET name = EXCLUDED.name;"
expect_fail "two IVRs cannot share a number" "$A" "ivr_numbers_tenant_id_number_key" \
  "INSERT INTO ivr_numbers (tenant_id, number, flow_id, created_by, updated_by) VALUES ('$A', '8000', '$FA', 't', 't');"
expect_fail "IVR number in park range 70xx" "$A" "reserved" \
  "INSERT INTO ivr_numbers (tenant_id, number, flow_id, created_by, updated_by) VALUES ('$A', '7005', '$FA', 't', 't');"
expect_fail "IVR number equal to an emergency number" "$A" "emergency" \
  "INSERT INTO ivr_numbers (tenant_id, number, flow_id, created_by, updated_by) VALUES ('$A', '8099', '$FA', 't', 't');"
expect_fail "IVR number must be four digits" "$A" "ivr_numbers_number_check" \
  "INSERT INTO ivr_numbers (tenant_id, number, flow_id, created_by, updated_by) VALUES ('$A', '800', '$FA', 't', 't');"
expect_fail "bad override mode" "$A" "ivr_numbers_schedule_override_check" \
  "UPDATE ivr_numbers SET schedule_override = '{\"mode\":\"lunch\"}' WHERE number = '8000';"
expect_ok   "override with a start and an end" "$A" \
  "WITH u AS (UPDATE ivr_numbers SET schedule_override = '{\"mode\":\"holiday\",\"from\":\"2030-01-01T00:00:00Z\",\"until\":\"2030-01-02T00:00:00Z\"}' WHERE number = '8000' RETURNING 1) SELECT 1 / count(*) FROM u;"

# --- tenants are separate
expect_ok   "tenant B may use 8000 and 8001 for itself" "$B" \
  "INSERT INTO ivr_numbers (tenant_id, number, flow_id, created_by, updated_by) VALUES ('$B', '8001', '$FB', 't', 't');"
out=$(app_sql "$B" <<<"SELECT count(*) FROM ivr_numbers;")
[ "$out" = 1 ] && pass "RLS: tenant B sees only its own number" || fail "RLS: tenant B sees $out rows"
expect_fail "tenant B cannot point a number at tenant A's flow" "$B" "violates" \
  "INSERT INTO ivr_numbers (tenant_id, number, flow_id, created_by, updated_by) VALUES ('$B', '8002', '$FA', 't', 't');"
expect_fail "tenant B cannot write tenant A's row" "$B" "row-level security" \
  "INSERT INTO ivr_numbers (tenant_id, number, flow_id, created_by, updated_by) VALUES ('$A', '8077', '$FA', 't', 't');"

# --- pbx-provisioner reads every tenant's numbers, read only
out=$(admin_psql -c "SET ROLE zen_pbx_provisioner; SELECT count(*) FROM ivr_numbers WHERE tenant_id IN ('$A', '$B');" 2>&1)
[ "$out" = 4 ] && pass "pbx-provisioner reads all IVR numbers" || fail "pbx-provisioner read: $out"
out=$(admin_psql -c "SET ROLE zen_pbx_provisioner; DELETE FROM ivr_numbers;" 2>&1)
grep -q "permission denied" <<<"$out" && pass "pbx-provisioner cannot change IVR numbers" || fail "pbx-provisioner write: $out"

# --- published flow lists the recordings of no-input and invalid prompts too
out=$(admin_psql -c "SELECT string_agg(p->>'language' || '/' || (p->>'name'), ' ' ORDER BY p->>'name', p->>'language')
                      FROM jsonb_array_elements(ivr_published_flow('$FA')->'prompts') p;")
[ "$out" = "ar/invalid-ar en/invalid-en en/main-en ar/noinput-ar" ] && pass "ivr_published_flow lists menu retry recordings" \
  || fail "ivr_published_flow prompts: $out"

# --- a flow with numbers is not deleted; the tenant still is
expect_fail "a flow with numbers cannot be deleted" "$A" "violates foreign key" "DELETE FROM ivr_flows WHERE id = '$FA';"
admin_psql -c "DELETE FROM tenants WHERE id IN ('$A', '$B')" >/dev/null 2>&1 && pass "deleting the tenant removes its numbers and flows" \
  || fail "tenant delete failed"

exit $FAILED
