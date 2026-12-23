# ZenConnect FreeSWITCH (PBX / B2BUA) - dev image built from Alpine's official packages.
FROM alpine:3.22

RUN apk add --no-cache \
      freeswitch freeswitch-sample-config freeswitch-sounds-en-us-callie-8000 freeswitch-sounds-music-8000 freeswitch-pgsql \
      freeswitch-flite \
      tini

COPY conf/ /tmp/zen-conf/

RUN cd /etc/freeswitch \
 # Kamailio is the only SIP edge: drop the external and IPv6 profiles.
 && rm -rf sip_profiles/external sip_profiles/external.xml \
           sip_profiles/external-ipv6 sip_profiles/external-ipv6.xml sip_profiles/internal-ipv6.xml \
 # No sample users and no shared password: tenants come from provision.py.
 && rm -rf directory/default \
 && cp /tmp/zen-conf/directory_default.xml directory/default.xml \
 && cp /tmp/zen-conf/public.xml dialplan/public.xml \
 && rm -rf dialplan/public \
 && cp /tmp/zen-conf/dialplan_zen_tenants.xml dialplan/zen_tenants.xml \
 && cp /tmp/zen-conf/cdr_pg_csv.conf.xml.tpl autoload_configs/cdr_pg_csv.conf.xml.tpl \
 # trunk and call quality columns of the CDR (hangup hook of carrier calls, render.py)
 && mkdir -p scripts && cp /tmp/zen-conf/internal-quality.lua scripts/ && cp /tmp/zen-conf/zc_cdr.lua scripts/zc_cdr.lua \
 # Internal profile listens on 5070 (not opened in ufw); Kamailio owns 5060/5061/8443.
 && sed -i -E 's|data="internal_sip_port=[0-9]+"|data="internal_sip_port=5070"|' vars.xml \
 && sed -i -E 's|stun:stun.freeswitch.org|$${local_ip_v4}|g' vars.xml \
 # A re-INVITE that adds or removes a stream (audio call -> video in the browser phone) re-INVITEs the
 # bridged leg too; without it the other side never gets the video (channel variables fall back to globals).
 && sed -i -E 's|(<X-PRE-PROCESS cmd="set" data="internal_sip_port=5070"/>)|\1\n  <X-PRE-PROCESS cmd="set" data="rtp_pass_codecs_on_stream_change=true"/>|' vars.xml \
 && grep -q 'rtp_pass_codecs_on_stream_change=true' vars.xml \
 # Trust only the edge (ACL zen_edge, filled in at start): its calls and REGISTERs skip auth here,
 # because the edge already authenticated them against PostgreSQL. Everyone else must auth,
 # and no directory user has a SIP password, so they cannot.
 && P=sip_profiles/internal.xml \
 && sed -i -E 's|<param name="apply-inbound-acl" value="domains"/>|<param name="apply-inbound-acl" value="zen_edge"/>|' $P \
 && sed -i -E 's|<!--<param name="apply-register-acl" value="domains"/>-->|<param name="apply-register-acl" value="zen_edge"/>|' $P \
 # Keep each device's Contact so an extension rings on the desktop and the web phone.
 && sed -i -E 's|<!-- *(<param name="multiple-registrations" value="contact"/>) *-->|\1|' $P \
 && grep -qE '^ +<param name="multiple-registrations" value="contact"/>' $P \
 # Multi-tenant: keep the domain from the request (no forced single domain).
 && sed -i -E '/name="force-(register|subscription|register-db)-domain"/d' $P \
 # Media stays on loopback; RTPEngine relays it to the outside.
 && sed -i -E 's|<param name="rtp-ip" value="[^"]*"/>|<param name="rtp-ip" value="127.0.0.1"/>|' $P \
 && sed -i -E 's|<param name="ext-rtp-ip" value="[^"]*"/>|<param name="ext-rtp-ip" value="127.0.0.1"/>|' $P \
 # Topology hiding: no product name in SIP headers (the edge rewrites it in SDP o=/s= lines).
 && sed -i -E 's|<!-- *<param name="user-agent-string" value="[^"]*"/> *-->|<param name="user-agent-string" value="ZenConnect-PBX"/>|' $P \
 # Accept DTMF however it arrives (RFC 2833 or SIP INFO).
 && sed -i -E 's|(<param name="context" value="public"/>)|\1\n    <param name="liberal-dtmf" value="true"/>|' $P \
 && grep -q 'apply-register-acl" value="zen_edge"' $P \
 && grep -q 'apply-inbound-acl" value="zen_edge"' $P \
 && ! grep -q 'force-register-domain' $P \
 && grep -q 'rtp-ip" value="127.0.0.1"' $P \
 && grep -q 'user-agent-string" value="ZenConnect-PBX"' $P \
 # SIP trunks (ADR 0014): one gateway per tenant trunk, rendered by pbx-provisioner; they reach the
 # carrier through the edge (Kamailio is their proxy), so carrier media also goes through RTPEngine.
 && sed -i -E 's|<gateways>|<gateways>\n    <X-PRE-PROCESS cmd="include" data="/etc/freeswitch/zen/gateways/*.xml"/>|' $P \
 && [ "$(grep -c 'zen/gateways/' $P)" = 1 ] \
 && grep -q 'zen/gateways/\*.xml' $P \
 # FreeSWITCH RTP on loopback, outside the RTPEngine range (the entrypoint sets the final numbers).
 && sed -i -E 's|<!-- *<param name="rtp-start-port" value="[0-9]+"/> *-->|<param name="rtp-start-port" value="20000"/>|; s|<!-- *<param name="rtp-end-port" value="[0-9]+"/> *-->|<param name="rtp-end-port" value="20999"/>|' \
      autoload_configs/switch.conf.xml \
 && grep -q 'rtp-start-port" value="20000"' autoload_configs/switch.conf.xml \
 # Modules listed in the sample config but not packaged by Alpine.
 && sed -i -E 's#^( *)(<load module="mod_(fsv|av)"/>)#\1<!-- \2 -->#' autoload_configs/modules.conf.xml \
 # XML CDRs (RTP stats/MOS for tests) and PostgreSQL CDRs.
 && sed -i -E 's#<!-- *(<load module="mod_xml_cdr"/>) *-->#\1#' autoload_configs/modules.conf.xml \
 && sed -i -E 's#(<load module="mod_cdr_csv"/>)#\1\n    <load module="mod_cdr_pg_csv"/>#' autoload_configs/modules.conf.xml \
 && grep -q '^ *<load module="mod_xml_cdr"/>' autoload_configs/modules.conf.xml \
 && grep -q '<load module="mod_cdr_pg_csv"/>' autoload_configs/modules.conf.xml \
 # IVR `say` prompts (English): flite text-to-speech
 && sed -i -E 's#<!-- *(<load module="mod_flite"/>) *-->#\1#' autoload_configs/modules.conf.xml \
 && grep -q '^ *<load module="mod_flite"/>' autoload_configs/modules.conf.xml \
 # Voicemail in other languages than English: pbx-provisioner writes the phrases (lang/ar.xml), read again at every
 # reloadxml like the dial plan. zen_languages tells the dial plan that this image reads them; without it, English.
 && sed -i -E 's|(<section name="languages"[^>]*>)|\1\n    <X-PRE-PROCESS cmd="include" data="/etc/freeswitch/zen/lang/*.xml"/>|' freeswitch.xml \
 && [ "$(grep -c 'zen/lang/\*.xml' freeswitch.xml)" = 1 ] \
 && sed -i -E 's|(<X-PRE-PROCESS cmd="set" data="internal_sip_port=5070"/>)|\1\n  <X-PRE-PROCESS cmd="set" data="zen_languages=1"/>|' vars.xml \
 && grep -q 'zen_languages=1' vars.xml \
 # Event socket only on loopback.
 && sed -i -E 's|<param name="listen-ip" value="[^"]*"/>|<param name="listen-ip" value="127.0.0.1"/>|' autoload_configs/event_socket.conf.xml \
 && grep -q 'internal_sip_port=5070' vars.xml \
 && rm -rf /tmp/zen-conf

COPY entrypoint.sh /usr/local/bin/zen-freeswitch-entrypoint
RUN chmod 755 /usr/local/bin/zen-freeswitch-entrypoint

ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/zen-freeswitch-entrypoint"]
