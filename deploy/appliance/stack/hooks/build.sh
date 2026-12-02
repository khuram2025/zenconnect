#!/usr/bin/env bash
# Run by build-bundle.sh: build the helper binaries the appliance hooks need into $2, from the
# repository at $1. The appliance has no Go toolchain, no source tree and no network.
set -euo pipefail
repo=$1 out=$2
(cd "$repo/services/acd" && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o "$out/devtoken" ./cmd/devtoken)
