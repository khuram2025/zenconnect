#!/usr/bin/env bash
# zenctl runs as root, so the files it and the setup scripts create belong to root. Some
# containers run as an unprivileged user and write into bind-mounted directories:
# pbx-provisioner (USER 1000:1000 in services/pbx-provisioner/Dockerfile unless .env sets
# HOST_UID/HOST_GID) keeps SIP credentials in secrets/, renders FreeSWITCH config into
# telephony/freeswitch/zen-generated and reads tenants.json (mounted read-only).
# Give those to that user (HOST_UID/HOST_GID from .env, else 1000), as on a developer machine.
set -euo pipefail
cd "$(dirname "$0")/.."
uid=$(sed -n 's/^HOST_UID=\([0-9][0-9]*\)$/\1/p' .env 2>/dev/null)
gid=$(sed -n 's/^HOST_GID=\([0-9][0-9]*\)$/\1/p' .env 2>/dev/null)
owner=${uid:-1000}:${gid:-1000}
mkdir -p secrets telephony/freeswitch/zen-generated
chown -R "$owner" secrets telephony/freeswitch/zen-generated
[ -e tenants.json ] && chown "$owner" tenants.json
chmod 700 secrets
