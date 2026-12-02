#!KAMAILIO
# ZenConnect SIP edge (Phase 1, dev).
#  - Only SIP entry point: UDP/TCP 5060 and TLS 5061 on the host address.
#  - Floods (pike) and known scanner user agents are banned for 5 minutes (htable ipban).
#  - Everything is relayed to FreeSWITCH on __SIP_IP__:__FS_PORT__ (not reachable from the LAN: ufw).
#  - REGISTERs get a Path header, so FreeSWITCH reaches phones back through this edge.
# __SIP_IP__ / __FS_PORT__ are filled in by the container entrypoint.

####### Global parameters #########
debug=2
log_stderror=yes
log_facility=LOG_LOCAL0
children=4
tcp_children=2
auto_aliases=no
listen=udp:__SIP_IP__:5060
listen=tcp:__SIP_IP__:5060
listen=tls:__SIP_IP__:5061
enable_tls=yes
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

modparam("ctl", "binrpc", "unix:/run/kamailio/kamailio_ctl")
modparam("tls", "config", "/etc/kamailio/tls.cfg")
modparam("tm", "fr_timer", 5000)
modparam("tm", "fr_inv_timer", 60000)
modparam("rr", "append_fromtag", 0)
modparam("path", "use_received", 1)

# Flood detection: more than 30 requests per 2 s from one IP => banned.
modparam("pike", "sampling_time_unit", 2)
modparam("pike", "reqs_density_per_unit", 30)
modparam("pike", "remove_latency", 4)
modparam("htable", "htable", "ipban=>size=8;autoexpire=300;")

####### Routing #########
request_route {
	route(REQINIT);

	if (is_method("CANCEL")) {
		if (t_check_trans()) route(RELAY);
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
	if (src_ip == __SIP_IP__ && src_port == __FS_PORT__) {
		loose_route();
		route(RELAY);
		exit;
	}

	# Endpoint -> FreeSWITCH.
	remove_hf("Route");
	force_rport();

	if (is_method("OPTIONS") && uri == myself && $rU == $null) {
		sl_send_reply("200", "Keepalive");
		exit;
	}

	if (is_method("REGISTER")) {
		add_path_received();
	}

	$du = "sip:__SIP_IP__:__FS_PORT__";
	route(RELAY);
}

route[REQINIT] {
	# Banned sources are dropped silently.
	if ($sht(ipban=>$si) != $null) {
		exit;
	}

	# The host itself (FreeSWITCH, tests) is trusted; everyone else is rate limited.
	if (src_ip != __SIP_IP__ && src_ip != 127.0.0.1) {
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

route[WITHINDLG] {
	if (loose_route()) {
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

route[RELAY] {
	if (!t_relay()) {
		sl_reply_error();
	}
	exit;
}
