#!/bin/sh
# Inject runtime settings and secrets into the FreeSWITCH config, then run in the foreground.
set -eu
: "${SIP_IP:?SIP_IP not set}"
: "${FS_ESL_PASSWORD:?FS_ESL_PASSWORD not set}"
: "${FS_CDR_DB_PASSWORD:?FS_CDR_DB_PASSWORD not set}"
: "${POSTGRES_DB:?POSTGRES_DB not set}"

CONF=/etc/freeswitch

# The sample default_password is not used by any user any more; make it unguessable anyway.
rand=$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')
sed -i -E "s|data=\"default_password=[^\"]*\"|data=\"default_password=${rand}\"|" "$CONF/vars.xml"

sed -i -E "s|<param name=\"password\" value=\"[^\"]*\"/>|<param name=\"password\" value=\"${FS_ESL_PASSWORD}\"/>|" \
  "$CONF/autoload_configs/event_socket.conf.xml"

# Pin the address FreeSWITCH binds to and advertises (host networking).
grep -q 'data="local_ip_v4=' "$CONF/vars.xml" \
  || sed -i "s|<include>|<include>\n  <X-PRE-PROCESS cmd=\"set\" data=\"local_ip_v4=${SIP_IP}\"/>|" "$CONF/vars.xml"

# ACL: only the SIP edge (same host address) is trusted.
ACL="$CONF/autoload_configs/acl.conf.xml"
grep -q 'name="zen_edge"' "$ACL" \
  || sed -i "s|<network-lists>|<network-lists>\n    <list name=\"zen_edge\" default=\"deny\">\n      <node type=\"allow\" cidr=\"${SIP_IP}/32\"/>\n    </list>|" "$ACL"

# Size of the phone system (docs/ops/sizing.md). A call between two phones is two sessions and takes two audio
# ports (even numbers) for each.
SW="$CONF/autoload_configs/switch.conf.xml"
sed -i -E \
  -e "s|(<param name=\"max-sessions\" value=\")[0-9]+|\1${FS_MAX_SESSIONS:-1000}|" \
  -e "s|(<param name=\"sessions-per-second\" value=\")[0-9]+|\1${FS_SESSIONS_PER_SECOND:-30}|" \
  -e "s|(<param name=\"rtp-start-port\" value=\")[0-9]+|\1${FS_RTP_PORT_MIN:-20000}|" \
  -e "s|(<param name=\"rtp-end-port\" value=\")[0-9]+|\1${FS_RTP_PORT_MAX:-21999}|" "$SW"

# Registrations are stored under this name. A pair of servers needs the same one on both, so that the standby
# knows where the phones are (docs/adr/0046-standby-server.md). Empty: the machine's name.
if [ -n "${FS_SWITCHNAME:-}" ]; then
  sed -i -E "s|(<!-- )?<param name=\"switchname\" value=\"[^\"]*\"/>( -->)?|<param name=\"switchname\" value=\"${FS_SWITCHNAME}\"/>|" "$SW"
fi

# CDRs to PostgreSQL.
sed -e "s|__DB_NAME__|${POSTGRES_DB}|" -e "s|__DB_PASSWORD__|${FS_CDR_DB_PASSWORD}|" \
  "$CONF/autoload_configs/cdr_pg_csv.conf.xml.tpl" > "$CONF/autoload_configs/cdr_pg_csv.conf.xml"
chmod 640 "$CONF/autoload_configs/cdr_pg_csv.conf.xml"

# fs_cli reads its password from here (used by the healthcheck and tests).
printf '[default]\npassword => %s\n' "$FS_ESL_PASSWORD" > /etc/fs_cli.conf
chmod 600 /etc/fs_cli.conf

mkdir -p /var/lib/freeswitch/storage /var/lib/freeswitch/recordings /var/log/freeswitch /var/run/freeswitch
chown -R freeswitch:freeswitch /var/lib/freeswitch /var/log/freeswitch /var/run/freeswitch
# /etc/freeswitch/zen is a read-only mount of generated config; leave it alone.
find /etc/freeswitch -path /etc/freeswitch/zen -prune -o -exec chown freeswitch:freeswitch {} +

# FreeSWITCH also writes every call record as a file. The database has them: keep a day for looking into problems.
(while :; do
  find /var/log/freeswitch/xml_cdr /var/log/freeswitch/cdr-csv -type f -mmin +1440 -delete 2>/dev/null || true
  sleep 3600
done) &

exec freeswitch -u freeswitch -g freeswitch -nonat -nf -nc
