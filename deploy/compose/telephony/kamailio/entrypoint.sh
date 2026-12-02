#!/bin/sh
# Render kamailio.cfg from the template, create a dev TLS certificate if none exists, run in the foreground.
set -eu
: "${SIP_IP:?SIP_IP not set}"
FS_PORT=${FS_PORT:-5070}

sed -e "s|__SIP_IP__|${SIP_IP}|g" -e "s|__FS_PORT__|${FS_PORT}|g" \
  /etc/kamailio/kamailio.cfg.tpl > /etc/kamailio/kamailio.cfg

TLS_DIR=/etc/kamailio/certs
mkdir -p "$TLS_DIR"
if [ ! -s "$TLS_DIR/server.pem" ]; then
  # Self-signed dev certificate. Production uses the appliance PKI (Phase 2).
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 825 \
    -subj "/CN=${SIP_IP}/O=ZenConnect Dev" -addext "subjectAltName=IP:${SIP_IP}" \
    -keyout "$TLS_DIR/server.key" -out "$TLS_DIR/server.pem" 2>/dev/null
  chmod 600 "$TLS_DIR/server.key"
fi

mkdir -p /run/kamailio
kamailio -c -f /etc/kamailio/kamailio.cfg
exec kamailio -DD -E -f /etc/kamailio/kamailio.cfg -m "${KAM_SHM_MB:-64}" -M "${KAM_PKG_MB:-8}"
