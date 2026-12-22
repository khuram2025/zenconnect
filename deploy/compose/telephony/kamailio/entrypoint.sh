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

# Certificate signed by this install's CA (deploy/compose/certs.sh), mounted read-only.
TLS_DIR=/etc/kamailio/certs
if [ ! -s "$TLS_DIR/server.pem" ] || [ ! -s "$TLS_DIR/server.key" ]; then
  echo "missing $TLS_DIR/server.pem/server.key - run deploy/compose/certs.sh (make up does)" >&2
  exit 1
fi

mkdir -p /run/kamailio
kamailio -c -f /etc/kamailio/kamailio.cfg
exec kamailio -DD -E -f /etc/kamailio/kamailio.cfg -m "${KAM_SHM_MB:-64}" -M "${KAM_PKG_MB:-8}"
