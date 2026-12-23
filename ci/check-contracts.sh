#!/usr/bin/env bash
# Contract checks across services (build plan P0-09). Run from anywhere:   ci/check-contracts.sh
#   openapi     every services/*/openapi.yaml (and openapi-*.json, such as the public API) is a valid OpenAPI document (Redocly, minimal rules:
#               errors fail, style warnings do not). Unquoted commas in YAML flow maps silently turn a
#               description into extra keys; this catches that and every other structural error.
#   migrations  deploy/compose/migrations/NNN_name.sql, each number used once, drafts in
#               docs/migrations-draft/ do not reuse an applied number
#   identity    ADR 0025: no shared static AI gateway token anywhere; every service that calls the
#               gateway on its own has a signing key wired in the stack file
#   limits      every service's database pool fits max_connections and the database's memory limit, and
#               the session store never evicts a sign-in (ci/check-limits.mjs)
#   load test   the load tests' own verdicts are right: no pass for failed calls or silent consoles (tests/load/test_*.py)
#   nightly     every tests/*_test.sh has a place in the nightly run or a reason to stay out (tests/nightly.list)
# Needs node (npx) and python3 with PyYAML (installed into a throw-away venv when missing).
set -uo pipefail
cd "$(dirname "$0")/.."

REDOCLY=@redocly/cli@1.34.25
failed=0
ok() { echo "ok    $1"; }
bad() { echo "::error::$1"; echo "FAIL  $1"; failed=1; }

# --- openapi ---------------------------------------------------------------------------------
n=0
for f in services/*/openapi.yaml services/*/openapi-*.json; do
  [ -e "$f" ] || continue
  n=$((n + 1))
  # its exit code decides: the text has colors, and there is none when the tool itself is missing
  if ! out=$(npx --yes "$REDOCLY" lint "$f" --extends=minimal --format=stylish 2>&1); then
    out=$(sed 's/\x1b\[[0-9;]*m//g' <<<"$out")
    bad "openapi: $f did not pass"; grep -E '^ +[0-9]+:[0-9]+ +error' <<<"$out" | head -20 || tail -n 5 <<<"$out"
  fi
done
[ "$n" -gt 0 ] || bad "openapi: no service specs found"
[ $failed = 0 ] && ok "openapi: $n service specs are valid"

# --- migrations ------------------------------------------------------------------------------
mig_failed=0
for f in deploy/compose/migrations/*.sql; do
  b=$(basename "$f")
  [[ "$b" =~ ^[0-9]{3}_[a-z0-9_]+\.sql$ ]] || { bad "migrations: $b is not named NNN_lower_case.sql"; mig_failed=1; }
done
dups=$(ls deploy/compose/migrations | cut -c1-3 | sort | uniq -d)
[ -z "$dups" ] || { bad "migrations: number(s) used twice: $dups"; mig_failed=1; }
if [ -d docs/migrations-draft ]; then
  for f in docs/migrations-draft/*.sql; do
    [ -e "$f" ] || continue
    num=$(basename "$f" | cut -c1-3)
    compgen -G "deploy/compose/migrations/${num}_*.sql" >/dev/null && { bad "migrations: draft $(basename "$f") reuses applied number $num"; mig_failed=1; }
  done
fi
[ $mig_failed = 0 ] && ok "migrations: $(ls deploy/compose/migrations | wc -l) files, numbers unique, drafts do not collide"

# --- service identity (ADR 0025) -------------------------------------------------------------
id_failed=0
hits=$(git grep -n 'AI_GATEWAY_TOKEN' -- services deploy tests ':!*.md' ':!tests/phase1o_test.sh' 2>/dev/null || true)  # phase1o checks for it
[ -z "$hits" ] || { bad "identity: a static AI gateway token is referenced:"; echo "$hits"; id_failed=1; }
py=python3
python3 -c 'import yaml' 2>/dev/null || {
  python3 -m venv /tmp/zc-contracts-venv >/dev/null && /tmp/zc-contracts-venv/bin/pip install -q pyyaml >/dev/null && py=/tmp/zc-contracts-venv/bin/python
}
if ! "$py" - <<'PY'
import re, sys, yaml
doc = yaml.safe_load(open("deploy/compose/docker-compose.yml"))
svcs = doc["services"]
callers = re.search(r'^CALLER_SERVICES="([^"]+)"', open("deploy/compose/service-keys.sh").read(), re.M).group(1).split()
problems = []
for name, s in svcs.items():
    env = s.get("environment") or {}
    if isinstance(env, list):
        env = dict(e.split("=", 1) if "=" in e else (e, "") for e in env)
    if "AI_GATEWAY_TOKEN" in env:
        problems.append(f"{name}: sets AI_GATEWAY_TOKEN")
    # voice-agent and dialer keep their keys in service-jwks.json, bound in the gateway (checked below)
    if "AI_GATEWAY_URL" in env and name not in callers and name not in ("voice-agent", "dialer"):
        problems.append(f"{name}: calls the gateway but has no signing key in service-keys.sh CALLER_SERVICES")
for name in callers:
    s = svcs.get(name)
    if not s:
        problems.append(f"{name}: in CALLER_SERVICES but not in the stack file"); continue
    files = [f["path"] if isinstance(f, dict) else f for f in (s.get("env_file") or [])]
    if not any(f.startswith("./secrets/") for f in files):
        problems.append(f"{name}: has no secrets env file for its signing key")
    if (s.get("environment") or {}).get("AI_GATEWAY_SIGNING_KID"):
        problems.append(f"{name}: AI_GATEWAY_SIGNING_KID in the stack file would override a rotated key id")
gw = svcs["ai-gateway"]["environment"]
for kid in ("voice-agent", "dialer"):
    if f"{kid}=service:{kid}" not in str(gw.get("AUTH_BOUND_KEYS", "")):
        problems.append(f"ai-gateway: AUTH_BOUND_KEYS does not bind the {kid} key")
for p in problems:
    print(p)
sys.exit(1 if problems else 0)
PY
then bad "identity: stack file breaks ADR 0025 (see above)"; id_failed=1; fi
[ $id_failed = 0 ] && ok "identity: no static gateway token; signing keys wired for every gateway caller"

# --- limits that only add up across services -------------------------------------------------
if out=$(node ci/check-limits.mjs); then ok "$out"; else echo "$out"; bad "limits: the stack file's limits do not fit the services (see above)"; fi

# --- load test client ------------------------------------------------------------------------
if out=$(cd tests/load && python3 -m unittest test_console test_calls_load 2>&1); then ok "load test: the checks of both load tests pass"; else echo "$out"; bad "load test: tests/load measures wrongly (see above)"; fi

# --- nightly run -----------------------------------------------------------------------------
if out=$(bash ci/nightly.sh check); then ok "$out"; else echo "$out"; bad "nightly: tests/nightly.list is out of step with tests/"; fi
if out=$(bash ci/safe-output.sh check); then ok "$out"; else echo "$out"; bad "test output: the filter for job logs is broken (see above)"; fi

# P7-01: the acceptance journey map names only checks and browser tests that exist.
if out=$(bash tests/journeys_test.sh --lint 2>&1); then ok "$out"; else echo "$out"; bad "journeys: tests/journeys/journeys.json is out of step with the tests"; fi

# P7-08: every console page the sales demo script opens exists in the console's routes.
if out=$(python3 - <<'PY'
import re, sys
script = open("docs/demo/sales-demo-script.md").read()
app = open("services/web-admin/web/src/App.tsx").read()
routes = set(re.findall(r'path="([^"]+)"', app))
paths = sorted(set(re.findall(r"`/northwind/([a-z0-9/-]+)`", script)))
missing = [p for p in paths if p not in routes]
if missing or not paths:
    print("demo script: no such console page: " + ", ".join(missing or ["(no pages found)"]))
    sys.exit(1)
print(f"demo script: {len(paths)} console pages, all exist")
PY
); then ok "$out"; else echo "$out"; bad "demo script: docs/demo/sales-demo-script.md names a page the console does not have"; fi

exit $failed
