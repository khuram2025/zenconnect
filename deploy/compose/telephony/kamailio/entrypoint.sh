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
  /etc/kamailio/kamailio.cfg.tpl > /etc/kamailio/kamailio.cfg

TLS_DIR=/etc/kamailio/certs
mkdir -p "$TLS_DIR"
if [ ! -s "$TLS_DIR/server.pem" ]; then
  # Self-signed dev certificate (SIP-TLS 5061, WSS 8443, web phone). Production uses the appliance PKI.
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 825 \
    -subj "/CN=${SIP_IP}/O=ZenConnect Dev" -addext "subjectAltName=IP:${SIP_IP}" \
    -keyout "$TLS_DIR/server.key" -out "$TLS_DIR/server.pem" 2>/dev/null
fi
chmod 644 "$TLS_DIR/server.pem"
chmod 600 "$TLS_DIR/server.key"

mkdir -p /run/kamailio
kamailio -c -f /etc/kamailio/kamailio.cfg
exec kamailio -DD -E -f /etc/kamailio/kamailio.cfg -m "${KAM_SHM_MB:-64}" -M "${KAM_PKG_MB:-8}"
