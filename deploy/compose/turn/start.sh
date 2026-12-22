#!/bin/sh
# Media relay (TURN) for browser phones on networks that block UDP or the call audio ports.
# Off by default: compose profile "turn" (docs/runbooks/operations.md).
#
# Logins are short-lived: user "<unix expiry>:<name>", password base64(HMAC-SHA1(TURN_SECRET, user)). The web
# console makes them for signed-in users; nothing is stored here.
#
# The relay may send to one place only, the audio ports of RTPEngine on this server, so it is no open proxy.
# It runs in its own Docker network on purpose. FreeSWITCH trusts what comes from the server's own address
# (acl zen_edge); on the host network a signed-in user could reach it through the relay.
set -eu
: "${TURN_SECRET:?TURN_SECRET not set}"
: "${SIP_IP:?SIP_IP not set}"
umask 077
conf=/tmp/turnserver.conf
{
  echo "listening-port=3478"
  echo "realm=zenconnect"
  echo "use-auth-secret"
  echo "static-auth-secret=$TURN_SECRET"
  echo "fingerprint"
  # one browser needs a few at a time; 40 kB/s is several times what a voice call uses
  echo "user-quota=12"
  echo "total-quota=${TURN_MAX_SESSIONS:-300}"
  echo "max-bps=40000"
  echo "no-tcp-relay"
  echo "no-multicast-peers"
  echo "denied-peer-ip=0.0.0.0-255.255.255.255"
  echo "denied-peer-ip=::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"
  echo "allowed-peer-ip=$SIP_IP"
  if [ -n "${ZC_RTP_ADVERTISE_IP:-}" ]; then echo "allowed-peer-ip=$ZC_RTP_ADVERTISE_IP"; fi
  if [ -s /tls/cert.pem ] && [ -s /tls/key.pem ]; then
    echo "tls-listening-port=5349"
    echo "cert=/tls/cert.pem"
    echo "pkey=/tls/key.pem"
  else
    echo "no-tls"
  fi
  echo "no-software-attribute"
  echo "userdb=/tmp/turndb"
  echo "pidfile=/tmp/turnserver.pid"
  echo "log-file=stdout"
} > "$conf"
exec turnserver -c "$conf"
