#!/usr/bin/env bash
# CI hook for services/call-export (see ci/check-service.sh): byte-compile, then the unit tests: the 27-field 3CX
# line on synthetic facts and the senders against collectors on 127.0.0.1. The end-to-end test with Postgres
# (test_db_loopback.py) runs in the phase0 job of .github/workflows/ci.yml. No external network.
set -euo pipefail
cd "$(dirname "$0")"
python3 -m venv .ci-venv
# shellcheck disable=SC1091
. .ci-venv/bin/activate
python -m pip install -q --upgrade pip
python -m pip install -q "psycopg[binary]==3.2.9"   # the same version as the Dockerfile
python -m py_compile call_export.py threecx_cdr.py
python -m unittest discover -v -p 'test_*.py'
