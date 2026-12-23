#!/bin/sh
# Render kamailio.cfg from the template, create a dev TLS certificate if none exists, run in the foreground.
set -eu
: "${SIP_IP:?SIP_IP not set}"
: "${KAM_DB_PASSWORD:?KAM_DB_PASSWORD not set}"
: "${KAM_AUTH_SECRET:?KAM_AUTH_SECRET not set}"
: "${KAM_TOPOH_KEY:?KAM_TOPOH_KEY not set}"
: "${POSTGRES_DB:?POSTGRES_DB not set}"
FS_PORT=${FS_PORT:-5070}
DB_URL="postgres://zen_kamailio:${KAM_DB_PASSWORD}@127.0.0.1:5432/${POSTGRES_DB}"

umask 077
sed -e "s|__SIP_IP__|${SIP_IP}|g" -e "s|__FS_PORT__|${FS_PORT}|g" \
    -e "s|__DB_URL__|${DB_URL}|g" -e "s|__AUTH_SECRET__|${KAM_AUTH_SECRET}|g" \
    -e "s|__TOPOH_KEY__|${KAM_TOPOH_KEY}|g" \
    -e "s|__CHILDREN__|${KAM_CHILDREN:-4}|g" -e "s|__TCP_CHILDREN__|${KAM_TCP_CHILDREN:-4}|g" \
  /etc/kamailio/kamailio.cfg.tpl > /etc/kamailio/kamailio.cfg

# Optional dedicated carrier interface (docs/carrier-interface.md). Off unless ZC_CARRIER_IPS is set:
# then no listener, no define, and the rendered configuration behaves exactly as before.
# ZC_CARRIER_IPS          carrier interface addresses (IPv4, comma separated), e.g. 100.64.50.2
# ZC_CARRIER_TRANSPORTS   which listeners to open on them: udp (default), tcp, tls (comma separated)
# An address that is not configured on this host is skipped with an error in the log; the phone side
# keeps working and trunks bound to it are refused (503), never sent from another address.
KAM_DEFINES=""
CARRIER_CFG=/etc/kamailio/carrier-listen.cfg
: > "$CARRIER_CFG"
if [ -n "${ZC_CARRIER_IPS:-}" ]; then
  host_has_ip() {  # the address is local on this host (network_mode: host shares the host's tables)
    awk -v ip="$1" '$0 ~ "\\|-- "ip"$" {found=1; next} found && /\/32 host LOCAL/ {ok=1; exit} {found=0} END {exit !ok}' \
      /proc/net/fib_trie
  }
  transports=$(echo "${ZC_CARRIER_TRANSPORTS:-udp}" | tr ',' ' ')
  n=0
  for ip in $(echo "$ZC_CARRIER_IPS" | tr ',' ' '); do
    if ! echo "$ip" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$' || [ "$ip" = "$SIP_IP" ] || [ "${ip%%.*}" = 127 ]; then
      echo "ZC_CARRIER_IPS: '$ip' is not a usable carrier interface address" >&2
      exit 1
    fi
    if ! host_has_ip "$ip"; then
      echo "ERROR carrier interface $ip is not configured on this host: no listener; trunks bound to it are refused" >&2
      continue
    fi
    for t in $transports; do
      case "$t" in
        udp) echo "listen=udp:${ip}:5060 name \"car_udp_${n}\"" >> "$CARRIER_CFG" ;;
        tcp) echo "listen=tcp:${ip}:5060 name \"car_tcp_${n}\"" >> "$CARRIER_CFG" ;;
        tls) echo "listen=tls:${ip}:5061 name \"car_tls_${n}\"" >> "$CARRIER_CFG" ;;
        *) echo "ZC_CARRIER_TRANSPORTS: unknown transport '$t'" >&2; exit 1 ;;
      esac
    done
    n=$((n + 1))
    echo "carrier interface $ip: listening on $transports" >&2
  done
  [ "$n" -gt 0 ] && KAM_DEFINES="-A WITH_CARRIER_IF"
fi

# Certificate signed by this install's CA (deploy/compose/certs.sh), mounted read-only.
TLS_DIR=/etc/kamailio/certs
if [ ! -s "$TLS_DIR/server.pem" ] || [ ! -s "$TLS_DIR/server.key" ]; then
  echo "missing $TLS_DIR/server.pem/server.key - run deploy/compose/certs.sh (make up does)" >&2
  exit 1
fi

mkdir -p /run/kamailio
# shellcheck disable=SC2086
kamailio -c $KAM_DEFINES -f /etc/kamailio/kamailio.cfg
# shellcheck disable=SC2086
exec kamailio -DD -E $KAM_DEFINES -f /etc/kamailio/kamailio.cfg -m "${KAM_SHM_MB:-64}" -M "${KAM_PKG_MB:-8}"
