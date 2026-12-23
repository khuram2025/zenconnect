#!/usr/bin/env bash
# CI hook for services/pbx-control (see ci/check-service.sh): byte-compile, then the unit tests
# (test_*.py) with a fake event socket and fake NATS. No FreeSWITCH and no network calls.
set -euo pipefail
cd "$(dirname "$0")"
python3 -m venv .ci-venv
# shellcheck disable=SC1091
. .ci-venv/bin/activate
python -m pip install -q --upgrade pip
python -m pip install -q nats-py==2.10.0   # the same version as the Dockerfile
python -m py_compile pbx_control.py ivr.py denials.py monitor.py extstatus.py csat.py phonecalls.py queueannounce.py phonealerts.py voicemailtext.py
python -m unittest discover -v -p 'test_*.py'
python check_trace.py
python check_signals.py pbx_control.py
