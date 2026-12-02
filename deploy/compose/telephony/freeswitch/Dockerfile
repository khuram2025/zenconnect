# ZenConnect FreeSWITCH (PBX / B2BUA) - dev image built from Alpine's official packages.
FROM alpine:3.22

RUN apk add --no-cache \
      freeswitch freeswitch-sample-config freeswitch-sounds-en-us-callie-8000 \
      tini \
 && cd /etc/freeswitch \
 # Kamailio is the only SIP edge: drop the external and IPv6 profiles.
 && rm -rf sip_profiles/external sip_profiles/external.xml \
           sip_profiles/external-ipv6 sip_profiles/external-ipv6.xml sip_profiles/internal-ipv6.xml \
 # Internal profile listens on 5070 (not opened in ufw); Kamailio owns 5060/5061.
 && sed -i -E 's|data="internal_sip_port=[0-9]+"|data="internal_sip_port=5070"|' vars.xml \
 # No STUN lookups: media and signalling use the host's LAN address.
 && sed -i -E 's|stun:stun.freeswitch.org|$${local_ip_v4}|g' vars.xml \
 # RTP range must match the ufw rule 16384-16584/udp.
 && sed -i -E 's|<!-- *<param name="rtp-start-port" value="[0-9]+"/> *-->|<param name="rtp-start-port" value="16384"/>|; s|<!-- *<param name="rtp-end-port" value="[0-9]+"/> *-->|<param name="rtp-end-port" value="16584"/>|' \
      autoload_configs/switch.conf.xml \
 # Modules listed in the sample config but not packaged by Alpine.
 && sed -i -E 's#^( *)(<load module="mod_(fsv|av)"/>)#\1<!-- \2 -->#' autoload_configs/modules.conf.xml \
 # XML CDRs carry per-call RTP stats and MOS (used by the Phase 1 tests).
 && sed -i -E 's#<!-- *(<load module="mod_xml_cdr"/>) *-->#\1#' autoload_configs/modules.conf.xml \
 && grep -q '^ *<load module="mod_xml_cdr"/>' autoload_configs/modules.conf.xml \
 # Event socket only on loopback.
 && sed -i -E 's|<param name="listen-ip" value="[^"]*"/>|<param name="listen-ip" value="127.0.0.1"/>|' autoload_configs/event_socket.conf.xml \
 && grep -q 'rtp-start-port" value="16384"' autoload_configs/switch.conf.xml \
 && grep -q 'rtp-end-port" value="16584"' autoload_configs/switch.conf.xml \
 && grep -q 'internal_sip_port=5070' vars.xml

COPY entrypoint.sh /usr/local/bin/zen-freeswitch-entrypoint
RUN chmod 755 /usr/local/bin/zen-freeswitch-entrypoint

ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/zen-freeswitch-entrypoint"]
