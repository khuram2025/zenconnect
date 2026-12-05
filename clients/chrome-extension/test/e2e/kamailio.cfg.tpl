#!KAMAILIO
# Test SIP edge for the extension's end-to-end test: a real Kamailio registrar/proxy with the same
# WebSocket handling as the ZenConnect edge (deploy/compose/telephony/kamailio): WSS on TLS for the
# extension, plain WS for the far-end test phones, digest auth against HA1, Record-Route and
# Contact aliases for WebSocket clients. Media flows browser to browser (no RTPEngine needed).
# Numbers of 7+ digits go to extension __CARRIER__, standing in for the lab carrier.

debug=2
log_stderror=yes
memdbg=5
memlog=5
children=2
tcp_children=2
auto_aliases=no
listen=tls:127.0.0.1:__WSS_PORT__
listen=tcp:127.0.0.1:__WS_PORT__
alias="__DOMAIN__"
enable_tls=yes
tcp_accept_no_cl=yes
tcp_connection_lifetime=3605
server_signature=no

mpath="__MPATH__"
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
loadmodule "htable.so"
loadmodule "auth.so"
loadmodule "usrloc.so"
loadmodule "registrar.so"
loadmodule "nathelper.so"
loadmodule "tls.so"
loadmodule "xhttp.so"
loadmodule "websocket.so"
loadmodule "ctl.so"
loadmodule "jsonrpcs.so"

modparam("ctl", "binrpc", "unix:__DIR__/kamailio_ctl")
modparam("tls", "config", "__DIR__/tls.cfg")
modparam("htable", "htable", "creds=>size=4;")
modparam("usrloc", "db_mode", 0)
modparam("registrar", "received_avp", "$avp(RECEIVED)")
modparam("nathelper", "received_avp", "$avp(RECEIVED)")
modparam("websocket", "keepalive_mechanism", 1)
modparam("websocket", "keepalive_timeout", 30)
modparam("rr", "enable_double_rr", 1)

event_route[htable:mod-init] {
__CREDS__
}

request_route {
	if (!mf_process_maxfwd_header("10")) {
		sl_send_reply("483", "Too Many Hops");
		exit;
	}
	if (!sanity_check("17895", "7")) {
		xlog("L_WARN", "malformed SIP from $si:$sp\n");
		exit;
	}
	if (proto == WS || proto == WSS) force_rport();

	if (is_method("CANCEL")) {
		if (t_check_trans()) t_relay();
		exit;
	}
	if (has_totag()) {
		route(WITHINDLG);
		exit;
	}
	if (!is_method("ACK")) {
		if (t_precheck_trans()) {
			t_check_trans();
			exit;
		}
		t_check_trans();
	}
	if (is_method("OPTIONS") && $rU == $null) {
		sl_send_reply("200", "Keepalive");
		exit;
	}

	route(AUTH);

	if (is_method("REGISTER")) {
		if (proto == WS || proto == WSS) fix_nated_register();
		if (!save("location")) sl_reply_error();
		xlog("L_INFO", "ZC-TEST REGISTER $fU expires=$hdr(Expires) contact=$ct\n");
		exit;
	}

	if (is_method("INVITE|SUBSCRIBE|REFER")) record_route();
	if ((proto == WS || proto == WSS) && is_method("INVITE|SUBSCRIBE|REFER")) add_contact_alias();

	# "PSTN" numbers go to the stand-in carrier phone.
	if ($rU =~ "^\+?[0-9]{7,}$") {
		xlog("L_INFO", "ZC-TEST carrier call $fU -> $rU\n");
		$avp(dialled) = $rU;
		$rU = "__CARRIER__";
		append_hf("X-Dialled: $avp(dialled)\r\n");
	}
	if (!lookup("location")) {
		sl_send_reply("404", "Not Found");
		exit;
	}
	xlog("L_INFO", "ZC-TEST $rm $fU -> $rU via $du\n");
	t_on_reply("REPLY");
	if (!t_relay()) sl_reply_error();
	exit;
}

route[AUTH] {
	if (is_method("ACK|CANCEL|PRACK")) return;
	$avp(ha1) = $sht(creds=>$fU);
	if ($avp(ha1) != $null && pv_auth_check("$fd", "$avp(ha1)", "1", "1")) {
		consume_credentials();
		return;
	}
	auth_challenge("$fd", "1");
	exit;
}

route[WITHINDLG] {
	if ((proto == WS || proto == WSS) && is_method("INVITE|UPDATE|REFER|SUBSCRIBE|NOTIFY") && is_present_hf("Contact")) {
		add_contact_alias();
	}
	if (loose_route()) {
		if (!isdsturiset()) handle_ruri_alias();
		t_on_reply("REPLY");
		if (!t_relay()) sl_reply_error();
		exit;
	}
	if (is_method("ACK")) {
		if (t_check_trans()) t_relay();
		exit;
	}
	sl_send_reply("404", "Not here");
	exit;
}

onreply_route[REPLY] {
	if ((proto == WS || proto == WSS) && status =~ "[12][0-9][0-9]") add_contact_alias();
}

event_route[xhttp:request] {
	set_reply_close();
	set_reply_no_connect();
	if ($hdr(Upgrade) =~ "websocket" && $hdr(Connection) =~ "Upgrade" && $rm =~ "GET") {
		if (ws_handle_handshake()) exit;
	}
	xhttp_reply("404", "Not Found", "", "");
}
