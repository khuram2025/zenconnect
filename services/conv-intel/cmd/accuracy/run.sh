#!/usr/bin/env bash
# Measures speech, answer and summary accuracy with real models (docs/accuracy.md). Starts a throwaway database
# and an ai-gateway on this machine, runs cmd/accuracy against them and removes both. Touches no other system.
#
#   OPENROUTER_API_KEY=... services/conv-intel/cmd/accuracy/run.sh -clips DIR[,DIR] -out DIR
#
# TEXT_MODEL (default qwen/qwen3.7-flash) with TEXT_PRICE_IN and TEXT_PRICE_OUT (USD per million tokens) choose
# another OpenRouter model for answers and summaries; TEXT_BASE_URL another OpenAI-compatible server. Without a key only the answers the product gives without a
# model are measured. Needs Go and the PostgreSQL server programs.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../../.." && pwd)"
MODEL=${TEXT_MODEL:-qwen/qwen3.7-flash}
work=$(mktemp -d)
pgbin=$(dirname "$(command -v initdb || ls /usr/lib/postgresql/*/bin/initdb | tail -1)")
as=(); if [ "$(id -u)" = 0 ]; then chown postgres "$work"; as=(runuser -u postgres --); fi
free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
pgport=$(free_port); gwport=$(free_port); gw=""
cleanup() {
  [ -z "$gw" ] || kill "$gw" 2>/dev/null || true
  "${as[@]}" "$pgbin/pg_ctl" -D "$work/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

"${as[@]}" "$pgbin/initdb" -D "$work/data" -U postgres --auth=trust -E UTF8 --no-instructions >/dev/null
"${as[@]}" "$pgbin/pg_ctl" -D "$work/data" -l "$work/pg.log" -w -o "-p $pgport -k $work -c listen_addresses=127.0.0.1 -c fsync=off" start >/dev/null
admin="postgres://postgres@127.0.0.1:$pgport/accuracy?sslmode=disable"
export PGOPTIONS="-c client_min_messages=warning"
q() { "$pgbin/psql" "$admin" -v ON_ERROR_STOP=1 -qXAt "$@"; }
"$pgbin/createdb" -h 127.0.0.1 -p "$pgport" -U postgres accuracy
q -v app_user=zen_app -v app_pass=test-only -v db_name=accuracy -f "$root/deploy/compose/initdb/sql/001_schema.sql" >/dev/null
q -c "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"
for f in "$root"/deploy/compose/migrations/*.sql; do q -1 -f "$f" >/dev/null; done
tid=$(q -c "INSERT INTO tenants (slug, name, sip_domain) VALUES ('accuracy', 'Accuracy test', 'accuracy.test') RETURNING id")

mkdir "$work/bin"
db="postgres://zen_app:test-only@127.0.0.1:$pgport/accuracy?sslmode=disable"
if [ -z "${OPENROUTER_API_KEY:-}" ]; then
  echo "OPENROUTER_API_KEY is not set: measuring only the answers given without a model"
  (cd "$root/services/conv-intel" && go build -o "$work/bin/" ./cmd/accuracy)
  "$work/bin/accuracy" run -tenant "$tid" -db "$db" "$@"
  exit
fi
(cd "$root/services/ai-gateway" && go build -o "$work/bin/" ./cmd/ai-gateway ./cmd/devtoken) &
(cd "$root/services/conv-intel" && go build -o "$work/bin/" ./cmd/accuracy) &
wait
"$work/bin/devtoken" -init "$work/keys" >/dev/null
python3 - "$MODEL" "${TEXT_PRICE_IN:-0.03}" "${TEXT_PRICE_OUT:-0.13}" "${TEXT_BASE_URL:-https://openrouter.ai/api/v1}" > "$work/policy.json" <<'PY'
import json, sys
model, pin, pout = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
route = {"targets": [{"provider": "openrouter", "model": model}], "attempt_timeout_ms": 30000}
print(json.dumps({
    "providers": {"openrouter": {"type": "openai", "base_url": sys.argv[4], "api_key_env": "OPENROUTER_API_KEY", "max_tokens_field": "max_tokens"}},
    "pricing": {"openrouter/" + model: {"input_per_mtok": pin, "output_per_mtok": pout}},
    "tenants": {"default": {"name": "accuracy", "limits": {"monthly_budget_usd": 2}, "tool_policy": {"default_effect": "deny", "tools": {}},
                            "routes": {r: route for r in ("default", "copilot", "call-summary")}}}}))
PY
AI_GATEWAY_ADDR="127.0.0.1:$gwport" AI_GATEWAY_POLICY_FILE="$work/policy.json" AUTH_JWKS_FILE="$work/keys/jwks.json" \
  "$work/bin/ai-gateway" >"$work/gateway.log" 2>&1 & gw=$!
for _ in $(seq 50); do curl -s --noproxy '*' -o /dev/null "http://127.0.0.1:$gwport/healthz" && break; sleep 0.1; done
"$work/bin/accuracy" run -gateway "http://127.0.0.1:$gwport" -signing-key "$work/keys/private.key" -tenant "$tid" \
  -db "$db" "$@" ||
  { grep -v '"level":"INFO"' "$work/gateway.log" | tail -5 >&2; exit 1; }
