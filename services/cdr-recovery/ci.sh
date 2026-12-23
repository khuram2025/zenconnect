#!/usr/bin/env bash
# CI hook for services/cdr-recovery (see ci/check-service.sh): byte-compile and the unit tests with a stand-in database.
# test_database.py needs ZC_TEST_PG (admin conninfo of a loopback Postgres with the migrations applied) and is skipped
# without it. No external network.
set -euo pipefail
cd "$(dirname "$0")"
python3 -m venv .ci-venv
# shellcheck disable=SC1091
. .ci-venv/bin/activate
python -m pip install -q --upgrade pip
python -m pip install -q "psycopg[binary]==3.2.9"   # the same version as the Dockerfile
python -m py_compile cdr_recovery.py
python -m unittest discover -v -p 'test_*.py'
