#!/bin/sh
# RTPEngine with two interfaces:
#   pub  = SIP_IP     (phones/browsers; ports 16384-16584 are the only RTP ports open in ufw)
#   priv = 127.0.0.1  (FreeSWITCH media stays on loopback)
# and, only with the optional dedicated carrier interface (docs/carrier-interface.md), one more per
# carrier address: car-<ip> = <ip> (media of trunks bound to it; the edge picks it per call).
set -eu
: "${SIP_IP:?SIP_IP not set}"
CARRIER_IFS=""
if [ -n "${ZC_CARRIER_IPS:-}" ]; then
  host_has_ip() {
    awk -v ip="$1" '$0 ~ "\\|-- "ip"$" {found=1; next} found && /\/32 host LOCAL/ {ok=1; exit} {found=0} END {exit !ok}' \
      /proc/net/fib_trie
  }
  for ip in $(echo "$ZC_CARRIER_IPS" | tr ',' ' '); do
    if ! echo "$ip" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$' || [ "$ip" = "$SIP_IP" ] || [ "${ip%%.*}" = 127 ]; then
      echo "ZC_CARRIER_IPS: '$ip' is not a usable carrier interface address" >&2
      exit 1
    fi
    if ! host_has_ip "$ip"; then
      echo "ERROR carrier interface $ip is not configured on this host: no media interface for it" >&2
      continue
    fi
    CARRIER_IFS="$CARRIER_IFS --interface=car-${ip}/${ip}"
    echo "carrier media interface car-$ip" >&2
  done
fi
# shellcheck disable=SC2086
exec rtpengine --config-file=none --foreground --log-stderr --log-level="${RTPE_LOG_LEVEL:-5}" \
  --table=-1 \
  --interface="pub/${SIP_IP}" --interface="priv/127.0.0.1" $CARRIER_IFS \
  --listen-ng=127.0.0.1:2223 \
  --listen-cli=127.0.0.1:9900 \
  --port-min="${RTP_PORT_MIN:-16384}" --port-max="${RTP_PORT_MAX:-16584}" \
  --delete-delay=0 --timeout=60 --silent-timeout=3600 --final-timeout=10800 \
  --tos=184 --num-threads=2
