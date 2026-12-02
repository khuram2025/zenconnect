#!/bin/sh
# Inject secrets from the environment into the FreeSWITCH config, then run in the foreground.
set -eu
: "${FS_DEFAULT_PASSWORD:?FS_DEFAULT_PASSWORD not set}"
: "${FS_ESL_PASSWORD:?FS_ESL_PASSWORD not set}"

CONF=/etc/freeswitch
sed -i -E "s|data=\"default_password=[^\"]*\"|data=\"default_password=${FS_DEFAULT_PASSWORD}\"|" "$CONF/vars.xml"
sed -i -E "s|<param name=\"password\" value=\"[^\"]*\"/>|<param name=\"password\" value=\"${FS_ESL_PASSWORD}\"/>|" \
  "$CONF/autoload_configs/event_socket.conf.xml"
if [ -n "${SIP_IP:-}" ]; then
  # Pin the address FreeSWITCH binds to and advertises (host networking).
  grep -q 'data="local_ip_v4=' "$CONF/vars.xml" \
    || sed -i "s|<include>|<include>\n  <X-PRE-PROCESS cmd=\"set\" data=\"local_ip_v4=${SIP_IP}\"/>|" "$CONF/vars.xml"
fi

# fs_cli reads its password from here (used by the healthcheck and tests).
printf '[default]\npassword => %s\n' "$FS_ESL_PASSWORD" > /etc/fs_cli.conf
chmod 600 /etc/fs_cli.conf

mkdir -p /var/lib/freeswitch/storage /var/log/freeswitch /var/run/freeswitch
chown -R freeswitch:freeswitch /var/lib/freeswitch /var/log/freeswitch /var/run/freeswitch /etc/freeswitch

exec freeswitch -u freeswitch -g freeswitch -nonat -nf -nc
