#!/usr/bin/env bash
# Per-install dev CA for the SIP edge (idempotent).
#  - deploy/compose/certs/ca.key + ca.crt: this install's own CA (each appliance gets its own;
#    the directory is git-ignored, ca.key is mode 600 and never leaves the box)
#  - certs/server.key + server.pem: Kamailio TLS (5061) / WSS (8443) and web phone certificate,
#    signed by that CA, SAN = SIP_IP + every tenant SIP domain (tenants.json and the database)
# Re-issues the server certificate when it is missing, not signed by this CA, expiring within
# 30 days or its SAN list changed, then restarts kamailio + webphone if they are running.
set -euo pipefail
cd "$(dirname "$0")"
set -a; . ./.env; set +a
D=certs
umask 077
mkdir -p "$D"
chmod 700 "$D"

if [ ! -s "$D/ca.key" ] || [ ! -s "$D/ca.crt" ]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 \
    -subj "/CN=ZenConnect Dev CA $(hostname -s)/O=ZenConnect" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -keyout "$D/ca.key" -out "$D/ca.crt" 2>/dev/null
  echo "created install CA: $D/ca.crt"
fi

domains=$(jq -r '.tenants[].sip_domain' tenants.json)
db_domains=$(docker compose -f docker-compose.yml exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAX \
               -c "SELECT sip_domain FROM tenants WHERE sip_domain IS NOT NULL" 2>/dev/null || true)
san="IP:${SIP_IP}"
for d in $(printf '%s\n' $domains $db_domains | sort -u); do san="${san},DNS:${d}"; done

need=0
if [ ! -s "$D/server.pem" ] || [ ! -s "$D/server.key" ]; then need=1
elif ! openssl verify -CAfile "$D/ca.crt" "$D/server.pem" >/dev/null 2>&1; then need=1
elif ! openssl x509 -in "$D/server.pem" -noout -checkend 2592000 >/dev/null; then need=1
elif [ "$(cat "$D/server.san" 2>/dev/null)" != "$san" ]; then need=1
fi

if [ "$need" = 1 ]; then
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/CN=${SIP_IP}/O=ZenConnect" \
    -keyout "$D/server.key" -out "$D/server.csr" 2>/dev/null
  printf 'subjectAltName=%s\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' \
    "$san" > "$D/server.ext"
  openssl x509 -req -in "$D/server.csr" -CA "$D/ca.crt" -CAkey "$D/ca.key" -CAcreateserial -days 825 \
    -extfile "$D/server.ext" -out "$D/server.pem" 2>/dev/null
  echo "$san" > "$D/server.san"
  rm -f "$D/server.csr" "$D/server.ext"
  echo "issued server certificate: $san"
  docker compose -f docker-compose.yml restart kamailio webphone >/dev/null 2>&1 || true
fi
chmod 600 "$D/ca.key" "$D/server.key"
chmod 644 "$D/ca.crt" "$D/server.pem"
echo "install CA: $D/ca.crt ($(openssl x509 -in "$D/ca.crt" -noout -fingerprint -sha256 | cut -d= -f2))"
