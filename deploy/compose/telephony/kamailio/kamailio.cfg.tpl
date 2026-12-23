#!KAMAILIO
# ZenConnect SIP edge (Phase 1, dev).
#  - Only SIP entry point: UDP/TCP 5060, TLS 5061, WSS 8443 (WebRTC) on the host address.
#  - Plain WS on 127.0.0.1:8088 for the web console's TLS proxy (nginx, https://SIP_IP:9443/sip/ws).
#    Loopback is exempt from pike/IP bans, so wrong passwords over it lock the account (htable
#    acctban, 10 failures -> 10 minutes) instead of banning the shared proxy address.
#  - Authenticates every REGISTER and new request against PostgreSQL (sip_subscribers, HA1 only).
#  - Tenant boundary: a caller may only reach its own SIP domain.
#  - Floods, scanners and password guessing are banned for 5 minutes (htable ipban).
#  - Media is relayed by RTPEngine: phones talk to the edge address only; FreeSWITCH media stays
#    on loopback. WebRTC (DTLS-SRTP) and TLS phones (SDES-SRTP) are bridged to plain RTP inside.
#  - Topology hiding (topoh) on everything sent towards endpoints.
#  - REGISTERs get a Path header, so FreeSWITCH reaches phones back through this edge.
#  - Optional dedicated carrier interface (docs/carrier-interface.md, migration 050): only when the
#    entrypoint defines WITH_CARRIER_IF (ZC_CARRIER_IPS set and the address present on the host). Then
#    carrier-listen.cfg adds listeners on those addresses; trunks bound to one (Contact parameter zb) send
#    signalling and RTP only from it, and the edge accepts traffic there only from the configured peers of
#    an enabled bound trunk (anything else is dropped without an answer). Without it nothing changes.
# __PLACEHOLDERS__ are filled in by the container entrypoint.

####### Global parameters #########
debug=2
log_stderror=yes
log_facility=LOG_LOCAL0
children=__CHILDREN__
# 16 waits at the gate, the way to FreeSWITCH and 3 more tries there
max_branches=20
tcp_children=__TCP_CHILDREN__
auto_aliases=no
#!ifdef WITH_CARRIER_IF
# named sockets: topoh masks with the address of the socket a message leaves on (mask_ip "")
listen=udp:__SIP_IP__:5060 name "pub_udp"
listen=tcp:__SIP_IP__:5060 name "pub_tcp"
listen=tls:__SIP_IP__:5061 name "pub_tls"
listen=tls:__SIP_IP__:8443 name "pub_wss"
listen=tcp:127.0.0.1:8088 name "lo_ws"
include_file "/etc/kamailio/carrier-listen.cfg"
#!else
listen=udp:__SIP_IP__:5060
listen=tcp:__SIP_IP__:5060
listen=tls:__SIP_IP__:5061
listen=tls:__SIP_IP__:8443
listen=tcp:127.0.0.1:8088
#!endif
enable_tls=yes
tcp_accept_no_cl=yes
tcp_connection_lifetime=3605
server_signature=no
server_header="Server: ZenConnect-Edge"
user_agent_header="User-Agent: ZenConnect-Edge"

####### Modules #########
loadmodule "kex.so"
loadmodule "corex.so"
loadmodule "tm.so"
loadmodule "tmx.so"
loadmodule "sl.so"
loadmodule "rr.so"
loadmodule "pv.so"
loadmodule "maxfwd.so"
loadmodule "textops.so"
loadmodule "textopsx.so"
loadmodule "siputils.so"
loadmodule "xlog.so"
loadmodule "sanity.so"
loadmodule "ctl.so"
loadmodule "cfg_rpc.so"
loadmodule "pike.so"
loadmodule "htable.so"
loadmodule "path.so"
loadmodule "nathelper.so"
loadmodule "tls.so"
loadmodule "db_postgres.so"
loadmodule "auth.so"
loadmodule "auth_db.so"
loadmodule "rtpengine.so"
loadmodule "sdpops.so"
loadmodule "xhttp.so"
loadmodule "websocket.so"
loadmodule "topoh.so"
loadmodule "permissions.so"
loadmodule "jsonrpcs.so"
loadmodule "sipdump.so"
loadmodule "async.so"
modparam("sipdump", "enable", 1)
modparam("sipdump", "mode", 2)
event_route[sipdump:msg] {
    if ($sipdump(dst_port) == 15957 || $sipdump(len) > 30000) return;
    if ($sipdump(buf) =~ "^(SIP/2.0 |(REGISTER|INVITE|BYE|CANCEL|ACK|OPTIONS|INFO|PRACK|UPDATE|REFER|NOTIFY) )") {
        send_data("sip:127.0.0.1:15957", "P $sipdump(tag) $sipdump(proto) $sipdump(src_ip) $sipdump(src_port) $sipdump(dst_ip) $sipdump(dst_port) $sipdump(len)\n$sipdump(buf)");
    }
}

modparam("ctl", "binrpc", "unix:/run/kamailio/kamailio_ctl")
modparam("tls", "config", "/etc/kamailio/tls.cfg")
# per-connection TLS client settings ($xavp(tls=>server_id), $xavp(tls=>server_name) = SNI)
modparam("tls", "xavp_cfg", "tls")
modparam("tm", "fr_timer", 5000)
modparam("tm", "fr_inv_timer", 60000)
modparam("rr", "append_fromtag", 0)
modparam("path", "use_received", 1)
# received=IP~port~proto: no ';transport=ws' inside the Path URI. FreeSWITCH unescapes fs_path, and the
# default format turned that into a transport=ws parameter of the route itself (calls to WS clients failed 503).
modparam("path", "received_format", 1)

# Flood detection: more than 30 requests per 2 s from one IP => banned.
modparam("pike", "sampling_time_unit", 2)
modparam("pike", "reqs_density_per_unit", 30)
modparam("pike", "remove_latency", 4)
modparam("htable", "htable", "ipban=>size=8;autoexpire=300;")
modparam("htable", "htable", "authfail=>size=8;autoexpire=600;")
modparam("htable", "htable", "acctban=>size=8;autoexpire=600;")
#!ifdef WITH_CARRIER_IF
# carrier interface: one log line per dropped source per minute
modparam("htable", "htable", "cdrop=>size=8;autoexpire=60;")
#!endif

# Gate for new calls while the phone system is updated (zenctl rollout, docs/adr/0045-updates-without-dropped-calls.md):
# mode=hold: new calls wait here, with "100 Trying", for the seconds a part restarts; mode=refuse: new calls get
# 503 so that the calls in progress can end. Emergency numbers (zcemerg, number@domain) pass "refuse".
# Both expire by themselves, so an update that dies cannot leave the gate shut; the updater renews them.
modparam("htable", "htable", "zcgate=>size=2;autoexpire=45;")
modparam("htable", "htable", "zcemerg=>size=6;autoexpire=300;")
modparam("async", "workers", 2)

# Digest auth against PostgreSQL (role zen_kamailio, read-only, RLS policy edge_auth_read).
modparam("auth", "secret", "__AUTH_SECRET__")
modparam("auth", "nonce_expire", 300)
modparam("auth_db", "db_url", "__DB_URL__")
modparam("auth_db", "version_table", 0)
modparam("auth_db", "calculate_ha1", 0)
modparam("auth_db", "user_column", "username")
modparam("auth_db", "domain_column", "domain")
modparam("auth_db", "password_column", "ha1")
modparam("auth_db", "password_column_2", "ha1b")
modparam("auth_db", "use_domain", 1)
modparam("auth_db", "load_credentials", "")

# Media relay.
modparam("rtpengine", "rtpengine_sock", "udp:127.0.0.1:2223")

# WebRTC signalling.
# SIP trunks (ADR 0014): carrier addresses from kamailio_trunk_address (pbx-provisioner writes it and
# calls permissions.addressReload over JSON-RPC on 127.0.0.1:8088/RPC). tag = trunk id.
modparam("permissions", "db_url", "__DB_URL__")
modparam("permissions", "address_table", "kamailio_trunk_address")
modparam("permissions", "peer_tag_avp", "$avp(trunk_tag)")
modparam("permissions", "load_backends", 1)
modparam("jsonrpcs", "transport", 1)

modparam("websocket", "keepalive_mechanism", 1)
modparam("websocket", "keepalive_timeout", 30)

# Topology hiding: Via/Record-Route/Contact of the inside are encoded towards endpoints.
modparam("topoh", "mask_key", "__TOPOH_KEY__")
#!ifdef WITH_CARRIER_IF
# the carrier must see the carrier address, phones SIP_IP: mask with the outgoing socket's address
modparam("topoh", "mask_ip", "")
#!else
modparam("topoh", "mask_ip", "__SIP_IP__")
#!endif
modparam("topoh", "mask_callid", 0)
modparam("topoh", "event_mode", 1)

####### Routing #########
request_route {
	route(REQINIT);

	if (proto == WS || proto == WSS) {
		force_rport();
	}

	if (is_method("CANCEL")) {
		if (t_check_trans()) {
			rtpengine_delete();
			route(RELAY);
		}
		exit;
	}

	if (has_totag()) {
		route(WITHINDLG);
		exit;
	}

	# Absorb retransmissions of requests we already handle.
	if (!is_method("ACK")) {
		if (t_precheck_trans()) {
			t_check_trans();
			exit;
		}
		t_check_trans();
	}

	if (is_method("INVITE|SUBSCRIBE|REFER")) record_route();

	# FreeSWITCH -> endpoint: follow the Route built from the Path header.
	if (route(FROM_PBX)) {
		loose_route();
		route(TRUNK_OPTS);
		if (is_method("REGISTER")) route(PBX_REGISTER);
		if (is_method("INVITE")) route(RTP_FROM_PBX);
		route(RELAY);
		exit;
	}

	# Endpoint -> edge. Endpoints never get to set internal headers.
	remove_hf_re("^X-Zen-");
	remove_hf("Route");
	force_rport();

	# Carrier (SIP trunk, ADR 0014): trusted by source address, never challenged like a phone, and only
	# ever routed to FreeSWITCH's DID lookup (X-Zen-Trunk), never to a tenant's internal numbers.
	if (allow_source_address("1")) {
		route(CARRIER);
		exit;
	}

	if (is_method("OPTIONS") && uri == myself && $rU == $null) {
		sl_send_reply("200", "Keepalive");
		exit;
	}

	route(AUTH);

	if (is_method("REGISTER")) {
		# WebSocket clients register Contacts like sip:x@y.invalid;transport=ws. FreeSWITCH cannot send to a
		# ws Contact itself (it fails the call at once), so it gets the Contact without the transport and
		# reaches the client through the Path; Kamailio then uses the received ws connection.
		if (proto == WS || proto == WSS) {
			subst_hf("Contact", "/;transport=wss?//ig", "a");
		}
		add_path_received();
		$du = "sip:__SIP_IP__:__FS_PORT__";
		route(RELAY);
		exit;
	}

	# Tenant boundary: authenticated user of domain X may only address domain X.
	if ($rd != $fd) {
		xlog("L_NOTICE", "ZEN-XTENANT refused $fu -> $ru from $si\n");
		sl_send_reply("403", "Cross-tenant call refused");
		exit;
	}

	if ((proto == WS || proto == WSS) && is_method("INVITE|SUBSCRIBE|REFER")) add_contact_alias();
	route(TO_PBX);
}

# A new request for FreeSWITCH, from a phone or a carrier.
route[TO_PBX] {
	if (is_method("INVITE")) {
		route(GATE);
		if (!route(RTP_TO_PBX)) {
			# RTPEngine is out of ports or down: say so now instead of connecting a call without audio
			xlog("L_ERR", "ZEN-NOMEDIA no audio relay for $fu -> $ru ($ci)\n");
			append_to_reply("Retry-After: 30\r\n");
			send_reply("503", "No audio channel available");
			exit;
		}
		t_on_failure("PBX_SILENT");
	}
	$du = "sip:__SIP_IP__:__FS_PORT__";
	route(RELAY);
}

route[GATE] {
	if ($sht(zcgate=>mode) == $null) return;
	# No answer at all: this edge restarts in a moment, and the phone repeats the request until
	# the new one answers. (A held call would be lost with this process.)
	if ($sht(zcgate=>mode) == "silent") exit;
	if ($sht(zcgate=>mode) == "refuse") {
		$var(em) = $rU + "@" + $rd;
		# with one digit in front, for companies that dial 9 or 0 for a line
		$var(em1) = $(rU{s.substr,1,0}) + "@" + $rd;
		if ($sht(zcemerg=>$var(em)) != $null || $sht(zcemerg=>$var(em1)) != $null) return;
		append_to_reply("Retry-After: 120\r\n");
		send_reply("503", "Update in progress");
		exit;
	}
	if ($avp(held) == $null) $avp(held) = 0;
	$avp(held) = $avp(held) + 1;
	# Each wait uses up one of the call's branches (max_branches): 5 of 1 s, then 11 of 3 s, 38 s in all.
	if ($avp(held) > 16) {
		append_to_reply("Retry-After: 30\r\n");
		send_reply("503", "Update in progress");
		exit;
	}
	if ($avp(held) > 5) async_route("HELD", "3");
	else async_route("HELD", "1");
	exit;
}

route[HELD] {
	route(TO_PBX);
}

# FreeSWITCH did not answer at all (it is restarting): ask again, up to 15 s more. A refusal is passed on.
failure_route[PBX_SILENT] {
	if (t_is_canceled()) exit;
	if (t_branch_timeout() && !t_any_replied()) {
		if ($avp(pbxtry) == $null) $avp(pbxtry) = 0;
		if ($avp(pbxtry) < 3) {
			$avp(pbxtry) = $avp(pbxtry) + 1;
			$du = "sip:__SIP_IP__:__FS_PORT__";
			t_on_failure("PBX_SILENT");
			t_on_reply("RTP_REPLY");
			t_relay();
			exit;
		}
		rtpengine_delete();
	}
}

# WebSocket client relayed by the web console's TLS proxy (nginx on the host, 127.0.0.1 -> :8088)
route[VIA_PROXY] {
	if (src_ip == 127.0.0.1 && proto == WS) return 1;
	return -1;
}

# The trunk's tag (pbx-provisioner edge_tag): disabled:<id>, noinbound:<id>, or <id>[|flags]
# with R = the carrier may transfer (REFER), N = no INVITE with Replaces, S = calls must offer SRTP.
# A trunk bound to a carrier interface (050) has @<local address> at the end of its tag.
route[TRUNK_TAG] {
	$var(tt) = $avp(trunk_tag);
	if ($var(tt) =~ "@") $var(tt) = $(var(tt){s.select,0,@});
	$var(tid) = $var(tt);
	$var(tfl) = "";
	if ($var(tt) =~ "\|") {
		$var(tid) = $(var(tt){s.select,0,|});
		$var(tfl) = $(var(tt){s.select,1,|});
	}
}

route[CARRIER] {
	send_data("sip:127.0.0.1:15957", "C $avp(trunk_tag) $ft $ci");
	if ($avp(trunk_tag) =~ "^disabled:") {
		sl_send_reply("403", "Trunk disabled");
		exit;
	}
	if (is_method("OPTIONS")) {
		sl_send_reply("200", "OK");
		exit;
	}
	if (!is_method("INVITE")) {
		sl_send_reply("405", "Method Not Allowed");
		exit;
	}
	if ($avp(trunk_tag) =~ "^noinbound:") {
		sl_send_reply("403", "Incoming calls not allowed on this trunk");
		exit;
	}
	route(TRUNK_TAG);
	if ($var(tfl) =~ "N" && is_present_hf("Replaces")) {
		sl_send_reply("403", "Replaces not allowed on this trunk");
		exit;
	}
	if ($var(tfl) =~ "S" && !(has_body("application/sdp") && sdp_with_transport("RTP/SAVP"))) {
		sl_send_reply("488", "SRTP required");
		exit;
	}
#!ifdef WITH_CARRIER_IF
	# a bound trunk's media may only come from its media networks (grp 2): the carrier interface has
	# routes to nothing else
	if ($avp(trunk_tag) =~ "@" && has_body("application/sdp")) {
		route(CARRIER_MEDIA_OK);
		if ($var(media_ok) != 1) {
			xlog("L_WARN", "ZEN-CARRIER-MEDIA trunk $var(tid): media address $sdp(c:ip) not allowed, refused\n");
			sl_send_reply("488", "Media address not allowed");
			exit;
		}
	}
#!endif
	append_hf("X-Zen-Trunk: $var(tid)\r\n");
	# the first Diversion number, for the DID lookup when neither the request URI nor To holds the DID
	if (is_present_hf("Diversion")) {
		$var(dv) = $(hdr(Diversion){re.subst,/^[^<]*<?(sips?|tel):([^@;>]+).*$/\2/});
		if ($var(dv) =~ "^\+?[0-9]{3,16}$") append_hf("X-Zen-Diversion: $var(dv)\r\n");
	}
#!ifdef WITH_CARRIER_IF
	if ($Ri != "__SIP_IP__") force_send_socket(udp:__SIP_IP__:5060);
#!endif
	route(TO_PBX);
}

# A trunk's REGISTER (FreeSWITCH gateway -> carrier, ADR 0014): the carrier must send calls to this
# edge, never to FreeSWITCH, so the Contact becomes SIP_IP:5060 (5061 for TLS) with the transport the
# carrier is reached over; the gw parameter and user (the trunk's username) stay, and the edge
# recognises the calls by the carrier's address. The transport to the carrier comes from the
# request URI (the trunk's realm carries ;transport=tcp|tls).
route[PBX_REGISTER] {
	$var(t) = $(ru{uri.transport});
	if ($var(t) == $null || $var(t) == "" || $var(t) == "0") $var(t) = "udp";
	$var(p) = "5060";
	if ($var(t) == "tls") $var(p) = "5061";
	$var(cu) = $(ct{nameaddr.uri});
	# the trunk's public address (027 public_address: host or host:port) when the edge sits behind NAT
	$var(hp) = "__SIP_IP__:" + $var(p);
	if ($avp(zt_pub) != $null && $avp(zt_pub) != "") {
		$var(hp) = $avp(zt_pub);
		if (!($var(hp) =~ ":")) $var(hp) = $var(hp) + ":" + $var(p);
	}
	# a trunk bound to a carrier interface: the carrier sends calls to that address
	if ($avp(zt_bind) != $null && $avp(zt_bind) != "") $var(hp) = $avp(zt_bind) + ":" + $var(p);
	if ($var(cu) != $null && $var(cu) != "" && $ct != "*") {
		$var(gw) = $(var(cu){uri.param,gw});
		remove_hf("Contact");
		if ($var(gw) != "") {
			append_hf("Contact: <sip:$(var(cu){uri.user})@$var(hp);transport=$var(t);gw=$var(gw)>\r\n");
		} else {
			append_hf("Contact: <sip:$(var(cu){uri.user})@$var(hp);transport=$var(t)>\r\n");
		}
	}
	$avp(reg_transport) = $var(t);
	t_on_failure("PBX_REGISTER_FAILED");
}

# No reply from the carrier: say so (FreeSWITCH reports the reason; pbx-control adds the host).
# t_reply does not expand variables in the reason, hence fixed words.
failure_route[PBX_REGISTER_FAILED] {
#!ifdef WITH_CARRIER_IF
	# a bound trunk's next static peer when this one did not answer
	if (route(CARRIER_NEXT_PEER)) exit;
#!endif
	# a reply from the carrier (401, 403...) goes to FreeSWITCH as it is
	if (t_check_status("477|478")) {
		if ($avp(reg_transport) == "tls") {
			t_reply("503", "TLS connection failed: cannot connect");
		} else if (t_check_status("478")) {
			t_reply("503", "cannot resolve host");
		} else {
			t_reply("503", "cannot connect");
		}
		exit;
	}
	if (t_branch_timeout() && !t_any_replied()) {
		if ($avp(reg_transport) == "tls") {
			t_reply("503", "TLS connection failed: no TLS handshake");
		} else {
			t_reply("408", "No response from carrier (timeout)");
		}
	}
}

# FreeSWITCH -> carrier (a trunk gateway's REGISTER or call): the gateway's Contact carries the edge's
# per-trunk options (pbx-provisioner render.trunk_opts): zt trunk, zh next hop host~port~transport,
# zv=1 verify the carrier's TLS certificate, zs SRTP off|offer|required, zp public address.
# zb local carrier interface address (050): signalling and RTP leave only from it, zh is then the first
# static peer and za the others (peer~peer), and the SNI stays the trunk's host name.
route[TRUNK_OPTS] {
	$avp(zt_srtp) = $null;
	$avp(zt_pub) = $null;
	$avp(zt_bind) = $null;
	if (!is_method("INVITE|REGISTER|OPTIONS")) return;
    if ($ct != $null && $ct != "*") {
        $var(zcg) = $(ct{nameaddr.uri});
        $var(zcgid) = $(var(zcg){uri.param,gw});
        if ($var(zcgid) =~ "^zt_") {
            send_data("sip:127.0.0.1:15957", "C $var(zcgid) $ft $ci");
        }
    }
	$var(cu) = $(ct{nameaddr.uri});
	if ($var(cu) == $null || $var(cu) == "" || $(var(cu){uri.param,zt}) == "") return;
	$avp(zt_srtp) = $(var(cu){uri.param,zs});
	$avp(zt_pub) = $(var(cu){uri.param,zp});
	$avp(zt_bind) = $(var(cu){uri.param,zb});
	$var(zh) = $(var(cu){uri.param,zh});
	$var(sni) = $rd;
	if ($var(zh) != "") {
		$var(sni) = $(var(zh){s.select,0,~});
		$du = "sip:" + $var(sni) + ":" + $(var(zh){s.select,1,~}) + ";transport=" + $(var(zh){s.select,2,~});
	}
	if ($avp(zt_bind) != "") {
		$var(sni) = $rd;
#!ifdef WITH_CARRIER_IF
		route(CARRIER_OUT);
#!else
		# never send a bound trunk's traffic from the phone system address
		xlog("L_ERR", "ZEN-CARRIER-OUT $rm: trunk bound to $avp(zt_bind) but no carrier interface is enabled, refused\n");
		sl_send_reply("503", "Carrier interface not enabled");
		exit;
#!endif
	} else {
		$avp(zt_bind) = $null;
	}
	if ($(var(cu){uri.param,zv}) == "1") {
		# TLS client profile zc-verify (tls.cfg): the carrier's certificate must chain to a public CA;
		# SNI is the carrier's host name
		$xavp(tls=>server_id) = "zc-verify";
		$xavp(tls[0]=>server_name) = $var(sni);
	}
	if (is_method("INVITE")) {
		# the options are for the edge only: the carrier gets the gateway's Contact without them
		$var(cc) = $(var(cu){re.subst,/;z[thvspba]=[^;>]*//g});
		remove_hf("Contact");
		append_hf("Contact: <$var(cc)>\r\n");
	}
}

route[FROM_PBX] {
	if (src_ip == __SIP_IP__ && src_port == __FS_PORT__) return 1;
	return -1;
}

route[REQINIT] {
#!ifdef WITH_CARRIER_IF
	route(CARRIER_GATE);
#!endif
	# Banned sources are dropped silently.
	if ($sht(ipban=>$si) != $null) {
		exit;
	}

	# The host itself (FreeSWITCH, tests) is trusted; everyone else is rate limited.
	if (src_ip != __SIP_IP__ && src_ip != 127.0.0.1 && !allow_source_address("1")) {
		if (!pike_check_req()) {
			xlog("L_ALERT", "ZEN-BAN flood from $si:$sp method=$rm ua=$ua\n");
			$sht(ipban=>$si) = 1;
			exit;
		}
	}

	if ($(ua{s.tolower}) =~ "friendly-scanner|sipvicious|sipcli|sip-scan|sundayddr|iwar|vaxsipuseragent|pplsip") {
		xlog("L_ALERT", "ZEN-BAN scanner from $si:$sp ua=$ua\n");
		$sht(ipban=>$si) = 1;
		exit;
	}

	if (!mf_process_maxfwd_header("10")) {
		sl_send_reply("483", "Too Many Hops");
		exit;
	}

	if (!sanity_check("17895", "7")) {
		xlog("L_WARN", "malformed SIP from $si:$sp\n");
		exit;
	}
}

route[AUTH] {
	# behind the console proxy every browser shares 127.0.0.1: throttle per account instead of per IP
	if (route(VIA_PROXY) && $sht(acctban=>$fu) != $null) {
		sl_send_reply("403", "Too many failed sign-ins, try later");
		exit;
	}
	$var(rc) = auth_check("$fd", "sip_subscribers", "1");
	if ($var(rc) == 1) {
		consume_credentials();
		send_data("sip:127.0.0.1:15957", "D $fd $ft $ci");
		return;
	}
	if ($var(rc) == -2) {
		# wrong password: 10 failures from one IP within 10 minutes => ban
		if (route(VIA_PROXY)) {
			$sht(authfail=>$fu) = $sht(authfail=>$fu) + 1;
			xlog("L_NOTICE", "ZEN-AUTHFAIL $fu via console proxy ($sht(authfail=>$fu))\n");
			if ($sht(authfail=>$fu) >= 10) {
				xlog("L_ALERT", "ZEN-LOCK $fu: password guessing via console proxy\n");
				$sht(acctban=>$fu) = 1;
				sl_send_reply("403", "Too many failed sign-ins, try later");
				exit;
			}
			auth_challenge("$fd", "1");
			exit;
		}
		$sht(authfail=>$si) = $sht(authfail=>$si) + 1;
		xlog("L_NOTICE", "ZEN-AUTHFAIL $fu from $si ($sht(authfail=>$si))\n");
		if ($sht(authfail=>$si) >= 10 && src_ip != __SIP_IP__ && src_ip != 127.0.0.1) {
			xlog("L_ALERT", "ZEN-BAN password guessing from $si\n");
			$sht(ipban=>$si) = 1;
			exit;
		}
	}
	auth_challenge("$fd", "1");
	exit;
}

route[WITHINDLG] {
	# A WebSocket client's in-dialog target refresh (REFER, re-INVITE, UPDATE...) replaces its Contact in
	# FreeSWITCH's dialog: alias it too, or FreeSWITCH's NOTIFY/BYE afterwards go to a .invalid host
	# (blind transfer from a browser left the browser "in call").
	if ((proto == WS || proto == WSS) && is_method("INVITE|UPDATE|REFER|SUBSCRIBE|NOTIFY") && is_present_hf("Contact")) {
		add_contact_alias();
	}
	if (is_method("REFER") && !route(FROM_PBX) && allow_source_address("1")) {
		route(TRUNK_TAG);
		if (!($var(tfl) =~ "R")) {
			sl_send_reply("403", "Transfer not allowed on this trunk");
			exit;
		}
	}
	if (loose_route()) {
		# FreeSWITCH -> WebSocket client (ACK, BYE, re-INVITE): the client's Contact is a .invalid host;
		# the alias Kamailio added to it holds the ws connection (ip~port~proto)
		if (route(FROM_PBX) && $ru =~ ";alias=") {
			handle_ruri_alias();
			# the console proxy's ws connections live on the loopback listener; the double Record-Route
			# names the host address, which would make Kamailio look for the connection on the wrong socket
			if ($du =~ "^sip:127\.0\.0\.1:") force_send_socket(tcp:127.0.0.1:8088);
		}
		if (is_method("BYE")) {
			rtpengine_delete();
		} else if (is_method("INVITE|UPDATE") && has_body("application/sdp")) {
			if (route(FROM_PBX)) route(RTP_FROM_PBX);
			else route(RTP_TO_PBX);
		}
		route(RELAY);
		exit;
	}
	if (is_method("ACK")) {
		if (t_check_trans()) route(RELAY);
		exit;
	}
	sl_send_reply("404", "Not here");
	exit;
}

# Endpoint -> FreeSWITCH offer: whatever the endpoint speaks (RTP, SDES-SRTP, WebRTC DTLS-SRTP + ICE),
# FreeSWITCH gets plain RTP from RTPEngine on loopback.
# Note: RTPEngine wants the answer's direction= pair in the reverse order of the offer's.
route[RTP_TO_PBX] {
	if (!has_body("application/sdp")) return 1;
	$avp(rtpcommon) = "trust-address replace-origin replace-session-connection";
	# the outside leg's RTPEngine interface: pub, or the carrier interface the request came in on
	$var(side) = "pub";
#!ifdef WITH_CARRIER_IF
	if ($Ri != "__SIP_IP__" && $Ri != "127.0.0.1") $var(side) = "car-" + $Ri;
#!endif
	$avp(rtpanswer) = "direction=priv direction=" + $var(side) + " " + $avp(rtpcommon);
	# browsers: one telephone-event (8000) per call; see RTP_FROM_PBX
	if (proto == WS || proto == WSS) $avp(rtpcommon) = $avp(rtpcommon) + " codec-strip=telephone-event/48000";
	t_on_reply("RTP_REPLY");
	if (!rtpengine_offer("direction=$var(side) direction=priv $avp(rtpcommon) ICE=remove rtcp-mux-demux transport-protocol=RTP/AVP")) return -1;
	return 1;
}

# FreeSWITCH -> endpoint offer: match what the endpoint registered with.
route[RTP_FROM_PBX] {
	if (!has_body("application/sdp")) return;
	$avp(rtpcommon) = "trust-address replace-origin replace-session-connection";
	$avp(rtpanswer) = "direction=pub direction=priv " + $avp(rtpcommon);
#!ifdef WITH_CARRIER_IF
	# towards a carrier interface: a new call out a bound trunk (zb), or in-dialog where the double
	# Record-Route made loose_route() pick the carrier socket
	$var(cif) = "";
	if ($avp(zt_bind) != $null && $avp(zt_bind) != "") {
		$var(cif) = $avp(zt_bind);
	} else if ($fs != $null && $fs != "") {
		$var(cif) = $(fs{s.select,1,:});
		if ($var(cif) == "__SIP_IP__" || $var(cif) == "127.0.0.1") $var(cif) = "";
	}
	if ($var(cif) != "") {
		$var(side) = "car-" + $var(cif);
		$avp(rtpcommon) = "trust-address replace-origin replace-session-connection";
		$avp(rtpanswer) = "direction=" + $var(side) + " direction=priv " + $avp(rtpcommon);
		$var(tp) = "RTP/AVP";
		$var(osrtp) = "";
		if ($avp(zt_srtp) == "required") $var(tp) = "RTP/SAVP";
		if ($avp(zt_srtp) == "offer") $var(osrtp) = " OSRTP-offer";
		rtpengine_offer("direction=priv direction=$var(side) $avp(rtpcommon) transport-protocol=$var(tp)$var(osrtp)");
		route(HIDE_SDP);
		t_on_reply("RTP_REPLY");
		return;
	}
#!endif
	if ($avp(zt_srtp) != $null && $avp(zt_srtp) != "") {
		# a call out a trunk: off = RTP, offer = SRTP if the carrier takes it (OSRTP), required = SRTP
		if ($avp(zt_pub) =~ "^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$") $avp(rtpcommon) = $avp(rtpcommon) + " media-address=" + $avp(zt_pub);
		if ($avp(zt_srtp) == "required") {
			rtpengine_offer("direction=priv direction=pub $avp(rtpcommon) transport-protocol=RTP/SAVP");
		} else if ($avp(zt_srtp) == "offer") {
			rtpengine_offer("direction=priv direction=pub $avp(rtpcommon) transport-protocol=RTP/AVP OSRTP-offer");
		} else {
			rtpengine_offer("direction=priv direction=pub $avp(rtpcommon) transport-protocol=RTP/AVP");
		}
	} else if ($ru =~ "transport=wss?" || $du =~ "transport=wss?") {
		# Browsers get one telephone-event (8000). With telephone-event/48000 too, FreeSWITCH's re-offer for
		# a stream change (audio call -> video) renumbers the two, and the browser refuses the changed
		# payload type (JsSIP 500).
		rtpengine_offer("direction=priv direction=pub $avp(rtpcommon) transport-protocol=UDP/TLS/RTP/SAVPF ICE=force rtcp-mux-offer generate-mid SDES-off codec-strip=telephone-event/48000");
	} else if ($ru =~ "transport=tls") {
		rtpengine_offer("direction=priv direction=pub $avp(rtpcommon) transport-protocol=RTP/SAVP");
	} else {
		rtpengine_offer("direction=priv direction=pub $avp(rtpcommon) transport-protocol=RTP/AVP");
	}
	route(HIDE_SDP);
	t_on_reply("RTP_REPLY");
}

# Topology hiding for SDP towards endpoints: no product name in o=/s= lines.
route[HIDE_SDP] {
	if (msg_apply_changes()) {
		replace_body_all("FreeSWITCH", "ZenConnect");
	}
}

onreply_route[RTP_REPLY] {
#!ifdef WITH_CARRIER_IF
	# a carrier's answer on a carrier interface: its media address must be one of the trunk's networks
	if ($Ri != "__SIP_IP__" && $Ri != "127.0.0.1" && has_body("application/sdp") && status =~ "^(18[0-9]|2[0-9][0-9])$") {
		$avp(trunk_tag) = $null;
		if (allow_source_address("1")) {
			route(TRUNK_TAG);
			route(CARRIER_MEDIA_OK);
		} else {
			$var(media_ok) = 0;
		}
		if ($var(media_ok) != 1) {
			xlog("L_WARN", "ZEN-CARRIER-MEDIA answer from $si with media address $sdp(c:ip) not allowed, dropped\n");
			drop;
		}
	}
#!endif
	if ((proto == WS || proto == WSS) && status =~ "^(18[0-9]|2[0-9][0-9])$") add_contact_alias();
	if (has_body("application/sdp") && status =~ "^(18[0-9]|2[0-9][0-9])$") {
		rtpengine_answer("$avp(rtpanswer)");
		# replies coming from FreeSWITCH go to an endpoint
		if (route(FROM_PBX)) route(HIDE_SDP);
	} else if (status =~ "^[3-6][0-9][0-9]$") {
		rtpengine_delete();
	}
}

route[RELAY] {
	if (!t_relay()) {
		# a trunk's REGISTER that cannot even be sent (TLS connection refused...): say why
		if (is_method("REGISTER") && $avp(reg_transport) == "tls") {
			t_reply("503", "TLS connection failed: cannot connect");
		} else {
			sl_reply_error();
		}
	}
	exit;
}

#!ifdef WITH_CARRIER_IF
# ---- Dedicated carrier interface (050, docs/carrier-interface.md) ----
# Every request: on a carrier socket only an enabled bound trunk's peers, bound to that very address,
# get anywhere; anything else is dropped without an answer (no 403/407 for scanners). On the phone side
# a bound trunk's peer is never taken for a carrier.
route[CARRIER_GATE] {
	$avp(trunk_tag) = $null;
	if ($Ri == "__SIP_IP__" || $Ri == "127.0.0.1") {
		if (allow_source_address("1") && $avp(trunk_tag) =~ "@") {
			route(CARRIER_DROP_LOG);
			exit;
		}
		$avp(trunk_tag) = $null;
		return;
	}
	if (!allow_source_address("1")) {
		route(CARRIER_DROP_LOG);
		exit;
	}
	if (!($avp(trunk_tag) =~ "@") || $(avp(trunk_tag){s.select,1,@}) != $Ri || $avp(trunk_tag) =~ "^disabled:") {
		route(CARRIER_DROP_LOG);
		exit;
	}
}

route[CARRIER_DROP_LOG] {
	if ($sht(cdrop=>$si) == $null) {
		$sht(cdrop=>$si) = 1;
		xlog("L_NOTICE", "ZEN-CARRIER-DROP $rm from $si:$sp on $Ri:$Rp (not a peer of a trunk bound to this address)\n");
	}
}

# $var(media_ok) = 1 when the SDP connection address is in the trunk's media networks (grp 2, tag = $var(tid))
route[CARRIER_MEDIA_OK] {
	$var(media_ok) = 0;
	$var(keep_tag) = $avp(trunk_tag);
	$var(cip) = $sdp(c:ip);
	if ($var(cip) != $null && $var(cip) != "" && allow_address("2", "$var(cip)", "0")) {
		if ($avp(trunk_tag) == $var(tid)) $var(media_ok) = 1;
	}
	$avp(trunk_tag) = $var(keep_tag);
}

# FreeSWITCH -> carrier through a bound trunk: force the carrier socket; if this edge has no such
# socket, refuse rather than let the message leave from another address.
route[CARRIER_OUT] {
	$var(ctp) = $(var(zh){s.select,2,~});
	if ($var(zh) == "" || !($(var(zh){s.select,0,~}) =~ "^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$")) {
		xlog("L_ERR", "ZEN-CARRIER-OUT $rm: bound trunk without a static peer, refused\n");
		sl_send_reply("503", "Carrier peer not configured");
		exit;
	}
	if ($var(ctp) == "" || $var(ctp) == "0") $var(ctp) = "udp";
	$var(cport) = "5060";
	if ($var(ctp) == "tls") $var(cport) = "5061";
	$avp(zt_fs) = $var(ctp) + ":" + $avp(zt_bind) + ":" + $var(cport);
	$fs = $avp(zt_fs);
	if ($fs != $avp(zt_fs)) {
		xlog("L_ERR", "ZEN-CARRIER-OUT $rm: no carrier socket $avp(zt_fs) on this edge, refused\n");
		sl_send_reply("503", "Carrier interface not available");
		exit;
	}
	$avp(zt_peer_port) = $(var(zh){s.select,1,~});
	$avp(zt_alt) = $(var(cu){uri.param,za});
	if (is_method("INVITE")) t_on_failure("CARRIER_INVITE_FAILED");
	if (is_method("REGISTER")) {
		# topology hiding (topoh) leaves REGISTER alone: keep FreeSWITCH's Via (SIP_IP:5070) away from the
		# carrier and put it back on the replies. rport goes first (and the change is applied), or the core
		# would add received/rport to a Via that is no longer there.
		$avp(zt_via) = $hdr(Via);
		subst_hf("Via", "/;rport(=[0-9]*)?//", "f");
		if (!msg_apply_changes()) {
			sl_send_reply("500", "Cannot prepare REGISTER");
			exit;
		}
		remove_hf("Via");
		t_on_reply("CARRIER_REGISTER_REPLY");
	}
}

onreply_route[CARRIER_REGISTER_REPLY] {
	if ($avp(zt_via) != $null && $avp(zt_via) != "") insert_hf("Via: $avp(zt_via)\r\n");
}

# The next static peer of a bound trunk when this one did not answer at all (timeout, or the
# connection failed). Returns 1 when the request was sent again.
route[CARRIER_NEXT_PEER] {
	if ($avp(zt_bind) == $null || $avp(zt_alt) == $null || $avp(zt_alt) == "") return -1;
	if (t_any_replied() && !t_check_status("477|478")) return -1;
	if (!t_branch_timeout() && !t_check_status("477|478")) return -1;
	$var(next) = $(avp(zt_alt){s.select,0,~});
	if ($avp(zt_alt) =~ "~") {
		$avp(zt_alt) = $(avp(zt_alt){re.subst,/^[^~]*~//});
	} else {
		$avp(zt_alt) = "";
	}
	$du = "sip:" + $var(next) + ":" + $avp(zt_peer_port) + ";transport=" + $(avp(zt_fs){s.select,0,:});
	$fs = $avp(zt_fs);
	xlog("L_NOTICE", "ZEN-CARRIER-NEXT $rm to $var(next) (previous peer did not answer)\n");
	if (is_method("INVITE")) {
		t_on_failure("CARRIER_INVITE_FAILED");
	} else {
		t_on_failure("PBX_REGISTER_FAILED");
		t_on_reply("CARRIER_REGISTER_REPLY");
	}
	if (!t_relay()) return -1;
	return 1;
}

failure_route[CARRIER_INVITE_FAILED] {
	if (t_is_canceled()) exit;
	if (route(CARRIER_NEXT_PEER)) exit;
}

# Replies on a carrier socket only from the peers of a bound trunk.
reply_route {
	if ($Ri != "__SIP_IP__" && $Ri != "127.0.0.1" && !allow_source_address("1")) {
		xlog("L_NOTICE", "ZEN-CARRIER-DROP reply from $si:$sp on $Ri (not a peer)\n");
		drop;
	}
}
#!endif

# Topology hiding applies only to what goes to endpoints, not to FreeSWITCH.
event_route[topoh:msg-outgoing] {
	if ($sndto(ip) == "__SIP_IP__" && $sndto(port) == __FS_PORT__) {
		drop;
	}
}

# WebSocket upgrade for WebRTC clients: WSS on 8443, and plain WS on 127.0.0.1:8088 from the console proxy.
event_route[xhttp:request] {
	set_reply_close();
	set_reply_no_connect();
	if ($Rp == 8088 && $si == "127.0.0.1" && $hu =~ "^/RPC") {
		jsonrpc_dispatch();
		exit;
	}
	if ($Rp != 8443 && !($Rp == 8088 && $si == "127.0.0.1")) {
		xhttp_reply("403", "Forbidden", "", "");
		exit;
	}
	if ($hdr(Upgrade) =~ "websocket" && $hdr(Connection) =~ "Upgrade" && $rm =~ "GET") {
		if (ws_handle_handshake()) exit;
	}
	xhttp_reply("404", "Not Found", "", "");
}
