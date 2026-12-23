#!/usr/bin/env bash
# CI hook (ci/README.md): unit tests of the pure dial plan renderers (no FreeSWITCH, no database).
# The full dial plan is exercised on a real stack by .github/workflows/telephony.yml.
set -euo pipefail
cd "$(dirname "$0")"
python3 -m venv .ci-venv
# shellcheck disable=SC1091
. .ci-venv/bin/activate
python -m pip install -q nats-py==2.10.0 "psycopg[binary]==3.2.9" cryptography==51.0.1   # the same versions as the Dockerfile
python -m py_compile render.py groups.py trunksecrets.py pbx_provisioner.py
python -m unittest discover -s tests -v
