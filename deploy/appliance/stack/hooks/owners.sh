#!/usr/bin/env bash
# zenctl runs as root, so the files it and the setup scripts create belong to root. Some
# containers run as an unprivileged user and write into bind-mounted directories:
# pbx-provisioner (USER 1000:1000 in services/pbx-provisioner/Dockerfile) keeps SIP credentials
# in secrets/ and renders FreeSWITCH config into telephony/freeswitch/zen-generated.
# Give those directories to that user, as they are on a developer machine.
set -euo pipefail
cd "$(dirname "$0")/.."
owner=${ZC_SERVICE_OWNER:-1000:1000}
mkdir -p secrets telephony/freeswitch/zen-generated
chown -R "$owner" secrets telephony/freeswitch/zen-generated
chmod 700 secrets
