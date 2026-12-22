#!/bin/sh
# RTPEngine with two interfaces:
#   pub  = SIP_IP     (phones/browsers; the ports RTP_PORT_MIN-RTP_PORT_MAX must be open in the firewall)
#   priv = 127.0.0.1  (FreeSWITCH media stays on loopback; same port numbers, so keep them below FreeSWITCH's)
# Every phone, browser or carrier in a call takes two ports: 200 ports carry about 100 of them (50 calls between
# two phones). docs/ops/sizing.md has the sizes; deploy/compose/size.py sets them.
set -eu
: "${SIP_IP:?SIP_IP not set}"
exec rtpengine --config-file=none --foreground --log-stderr --log-level="${RTPE_LOG_LEVEL:-5}" \
  --table=-1 \
  --interface="pub/${SIP_IP}${ZC_RTP_ADVERTISE_IP:+!${ZC_RTP_ADVERTISE_IP}}" --interface="priv/127.0.0.1" \
  --listen-ng=127.0.0.1:2223 \
  --listen-cli=127.0.0.1:9900 \
  --port-min="${RTP_PORT_MIN:-16384}" --port-max="${RTP_PORT_MAX:-16584}" \
  --delete-delay=0 --timeout=60 --silent-timeout=3600 --final-timeout=10800 \
  --tos=184 --num-threads="${RTPE_THREADS:-2}"
