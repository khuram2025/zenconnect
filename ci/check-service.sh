#!/usr/bin/env bash
# Run one service's checks, the same way CI does:   ci/check-service.sh <name>
# Client apps live in clients/<name>/:                ci/check-service.sh clients/<name>
#
# Hook: if services/<name>/ci.sh (or clients/<name>/ci.sh) exists, CI runs only that script (from the service directory)
# and the defaults below are skipped. Otherwise the defaults depend on the files present:
#   go.mod                       gofmt -l (must be empty), go vet ./..., go test -race ./...
#   package.json                 npm ci, then the lint, typecheck, test and build scripts if defined
#   pyproject.toml / requirements*.txt
#                                venv, install, ruff check (if configured), pytest (if tests exist)
# The Docker image (services/<name>/Dockerfile) is built by the workflow, not by this script.
set -euo pipefail

name=${1:?usage: ci/check-service.sh <service-name> | clients/<app-name>}
case "$name" in
  clients/*/* | */../* | ../*) echo "bad name: $name" >&2; exit 2 ;;
  clients/*) rel=$name ;;
  */*) echo "bad name: $name" >&2; exit 2 ;;
  *) rel=services/$name ;;
esac
dir="$(cd "$(dirname "$0")/.." && pwd)/$rel"
[ -d "$dir" ] || { echo "no such service or app: $rel" >&2; exit 2; }
cd "$dir"

step() { echo "::group::$name: $*"; }
endstep() { echo "::endgroup::"; }
ran=0

if [ -f ci.sh ]; then
  step "ci.sh (service hook)"
  bash ./ci.sh
  endstep
  exit 0
fi

if [ -f go.mod ]; then
  ran=1
  step "gofmt"
  unformatted=$(gofmt -l . | grep -v '^vendor/' || true)
  if [ -n "$unformatted" ]; then
    echo "::error::gofmt needed in $rel:"; echo "$unformatted"; exit 1
  fi
  endstep
  step "go vet"; go vet ./...; endstep
  step "go test"; go test -race -count=1 ./...; endstep
fi

if [ -f package.json ]; then
  ran=1
  step "npm install"
  if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi
  endstep
  for s in lint typecheck test build; do
    if jq -e --arg s "$s" '.scripts[$s]' package.json >/dev/null; then
      step "npm run $s"; npm run "$s"; endstep
    fi
  done
fi

if [ -f pyproject.toml ] || compgen -G 'requirements*.txt' >/dev/null; then
  ran=1
  step "python install"
  python3 -m venv .ci-venv
  # shellcheck disable=SC1091
  . .ci-venv/bin/activate
  python -m pip install -q --upgrade pip
  for r in requirements*.txt; do [ -f "$r" ] && pip install -q -r "$r"; done
  if [ -f pyproject.toml ]; then
    pip install -q -e ".[test]" 2>/dev/null || pip install -q -e ".[dev]" 2>/dev/null || pip install -q -e .
  fi
  endstep
  if [ -f ruff.toml ] || [ -f .ruff.toml ] || grep -qs '^\[tool\.ruff' pyproject.toml; then
    step "ruff"; pip install -q ruff; ruff check .; endstep
  fi
  if compgen -G 'tests/*.py' >/dev/null || compgen -G 'test_*.py' >/dev/null || compgen -G '**/test_*.py' >/dev/null; then
    step "pytest"; pip install -q pytest; python -m pytest -q; endstep
  fi
fi

if [ "$ran" -eq 0 ]; then
  echo "::warning::$rel has no go.mod, package.json, pyproject.toml, requirements*.txt or ci.sh; nothing to test"
fi
