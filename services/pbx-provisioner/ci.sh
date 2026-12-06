#!/usr/bin/env bash
# CI hook (ci/README.md): unit tests of the pure dial plan renderers (no FreeSWITCH, no database).
# The full dial plan is exercised on a real stack by .github/workflows/telephony.yml.
set -euo pipefail
cd "$(dirname "$0")"
python3 -m py_compile render.py groups.py pbx_provisioner.py
python3 -m unittest discover -s tests -v
