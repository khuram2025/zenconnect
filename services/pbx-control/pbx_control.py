#!/usr/bin/env python3
"""pbx-control: FreeSWITCH event socket <-> NATS (ADR 0003, ADR 0004).

Events out (JetStream stream ZC_CALL, CloudEvents 1.0, id = UUIDv7 = Nats-Msg-Id, correlationid = call_id):
  zc.<tid>.call.started | call.answered | call.ended   one set per tenant A-leg (= one cdrs row)
  zc.<tid>.call.bridged | call.bridge_failed           outcome of call.cmd.bridge (ACD agent legs)
  zc.<tid>.call.held | call.resumed                    {call_id, extension?}: the call was put on / taken off hold
                                                       (desktop uuid_hold or a phone's hold), once per change

Commands in (NATS request/reply, queue group "pbx-control"). Request bodies are CloudEvents envelopes
(ADR 0003/0005; a bare JSON object is accepted too); replies are plain JSON {"ok": true, ...} or
{"ok": false, "code": ..., "message": ...}. The subject tenant must equal the envelope tenantid and own
the call/extension (else tenant_mismatch):
  zc.<tid>.call.cmd.bridge         {call_id, contact_id, queue_id, attempt, target:{type:"extension", value},
                                    ring_timeout_seconds, caller_id_name}   idempotent on (call_id, contact_id, attempt);
                                    a new bridge for a call cancels any agent leg still ringing for it.
                                    ring_all (ADR 0005 s12): targets:[{type:"extension", value, attempt}, ...] ring at
                                    once; the first to answer is bridged, the others are dropped (LOSE_RACE, "call
                                    completed elsewhere"); call.bridged / bridge_failed carry the leg's own attempt;
                                    the reply is ok once the legs are started (outcomes come as events)
  zc.<tid>.call.cmd.cancel_bridge  {call_id, contact_id, attempt}          drop the ringing agent leg(s), caller stays on hold
                                    (attempt = a leg's attempt, or the first attempt of a ring_all round: all its legs)
  zc.<tid>.call.cmd.queue_media    {call_id, contact_id, queue_id, media}   the caller moved to another ACD queue: its
                                    prompts and recording rule (same media object as the enqueue reply)
  zc.<tid>.call.cmd.callback       {contact_id, queue_id, attempt, target:{type:"extension", value}, number,
                                    ring_timeout_seconds, caller_id_name}   ADR 0005 s13: ring the agent, then dial the
                                    caller's number through the tenant dial plan; results as zc.<tid>.call.callback_result
                                    {contact_id, queue_id, attempt, call_id, outcome: agent_answered | customer_answered |
                                    customer_no_answer | customer_busy | agent_no_answer | failed, cause}
  zc.<tid>.call.cmd.queue_notify   {contact_id, queue_id, notification:{kind, ...}}   e-mail for queue supervisors
                                    (queuenotify.py; off unless SMTP_HOST and QUEUE_NOTIFY_EMAIL=on)
  zc.<tid>.call.cmd.transfer       {call_id, contact_id, attempt, target:{type: extension|voicemail|ivr|hangup, value}}
  zc.<tid>.call.cmd.originate      {from_extension, to_number, origin:{connector, record_id}, ring_timeout_seconds?, caller_id_number?}
  zc.<tid>.call.cmd.dial           {call_id, to_number, caller_id_number, caller_id_name?, ring_timeout_seconds, amd?, on_answer, origin}
                                    customer first (ADR 0004 section 4); events call.* (direction outbound, origin) + call.amd;
                                    on_answer {type: queue, ...} or {type: ai_agent, value: <agent id>, language?, node?,
                                    inputs?, fallback?: {type: queue, value: 80xx}} (ADR 0012 section 10: the live answer
                                    opens a voice agent session; call.ai_started / call.ai_unavailable follow)
  zc.<tid>.call.cmd.recording      {call_id, action: start|pause|resume|stop, reason?: policy|on_demand}   (ADR 0021)
                                    start records the A-leg in stereo (left = the A-leg's party) to
                                    <recordings>/<sip_domain>/<YYYYMMDD>/<call_id>.wav and sets zen_recording (CDR
                                    recording_path); idempotent (already:true). Reply {ok, path (relative), state,
                                    already, channel_roles}. pause/resume = uuid_record mask/unmask; resume is refused
                                    while a PCI pause holds the call; a start then records masked (state paused, pci).
                                    stop on a call not recording -> not_recording.
  zc.<tid>.call.cmd.parties        {call_id} -> {ok, extensions, pci}: the extensions on the call now (not the ones it was
                                    transferred away from) and whether a payment pause holds it (ADR 0169)
  zc.<tid>.pbx.cmd.device_check_sync {extension, sip_domain, event}
  zc.<tid>.pbx.cmd.vm_list         {extension} -> {ok, extension, new, total, messages:[{id, folder, created_at, read_at,
                                    caller_name, caller_number, duration_seconds, path}]}, newest first; path is relative
                                    to the voicemail root (web-admin mounts zc_voicemail read-only at /voicemail)
  zc.<tid>.pbx.cmd.vm_update       {extension, id, action: read|unread|delete} -> {ok, id, action, new, total}; the message
                                    must be in that extension's box; vm_read / vm_delete refresh the MWI lamp.
                                    For both, the FreeSWITCH domain comes from <tid> (generated directory), never the request.
  zc.<tid>.pbx.cmd.calls_alive     {call_ids (at most 200)} -> {ok, alive: [...]}: which calls still exist, so the ACD can free
                                    an agent whose call ended without it hearing; ok:false means unknown.
  zc.<tid>.pbx.cmd.registrations  {} -> {ok, extensions: ["1001", ...]}: the tenant's extensions with a phone registered
                                    now (desk phone, softphone, app); collab seeds presence with it.
  zc.<tid>.pbx.cmd.phone_calls | park | parked   browser phone: calls kept over a page refresh, call parking (phonecalls.py)
Registration events (core NATS, not stored): zc.<tid>.pbx.registration.changed {extension, registered} when an
  extension goes from no phone registered to at least one, or back (sofia::register|unregister|expire).
Agent desktop (web-admin): zc.<tid>.pbx.cmd.set_state|hangup|hold|resume|transfer|answer
  {agent_extension, state?, call_id? (or call_uuid), target?} -> {ok} or {ok:false, code, message}: set_state ->
  zc.<tid>.queue.cmd.agent_state at the ACD (offline = logged_out); hangup/hold/resume/transfer act on the call,
  which must be this tenant's and have agent_extension on it now (else not_your_call).
Streams never capture command subjects (ZC_CALL = zc.*.call.*), so the reply always comes from here.

Queue entry: tenant numbers 8000-8099 answer, hold on music and fire CUSTOM zc::queue; pbx-control
requests zc.<tid>.queue.cmd.enqueue {call_id, queue_number, caller_number, caller_name} (2 s).
Queue media (ADR 0005 s12): the enqueue reply's media {intro_prompt, comfort_prompt, comfort_interval_seconds,
languages, recording: policy|off|opt_out, opt_out_digit} is applied by queue_media(): the intro, then the
comfort prompt every interval, are played over the hold music with uuid_broadcast (recordings written by
pbx-provisioner to /zen/queue/prompts/<tid>/<lang>/<name>.wav, or the IVR's copy); they stop when an agent
answers or the call leaves the queue. While the caller waits, the opt-out key sets zc_rec_optout; call.cmd.recording
start then answers caller_opted_out, and queue_no_record for a queue whose recording is off (zc_queue_recording). The dial
plan follows both as well, and they hold when FreeSWITCH refuses to store them (denials.py): the dial plan sets
zc_queue_recording to undecided for a caller who enters a queue, it is <rule>_waiting while they wait, and only when they leave
without an opt-out is it policy or opt_out, which allows recording (may_record).
The IVR runtime calls queue_media() after its own enqueue. Callback key (ADR 0005 s13): media callback_digit; the
caller presses it, pbx-control asks zc.<tid>.queue.cmd.callback {call_id}, plays callback_prompt and hangs up.
IVR: a DID with target ivr parks the call in zc_ivr (CUSTOM zc::ivr); ivr.py runs the published flow
(zc.<tid>.ivr.call.started | node | ended). call.cmd.transfer {type: ivr, value: "<flow_id>[:<node_id>]"}
(the ACD's on_timeout) runs a flow again from that node.
No secrets in any payload. GET /healthz, /readyz on 127.0.0.1:HEALTH_PORT.
"""
import asyncio
import contextlib
import collections
import functools
import json
import socket
import ssl
import logging
import os
import re
import struct
import threading
import time
import unicodedata
import urllib.parse
import uuid
import weakref
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import nats
from nats.js.api import StorageType, StreamConfig
from nats.js.errors import NotFoundError

import extstatus
import featurecodes
import vmretention
import ivr
import phonecalls
import denials
import monitor
import phonealerts
import queueannounce
import queuenotify
import voicemailtext

log = logging.getLogger("pbx-control")
logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")
ENV = os.environ.get
STREAM = "ZC_CALL"
SOURCE = "service/pbx-control"
STATE = {"nats": False, "esl": False, "published": 0}
SIP_IP = ENV("SIP_IP", "127.0.0.1")
GW_HOST, GW_PORT = ENV("MEDIA_GW_HOST", "127.0.0.1"), int(ENV("MEDIA_GW_PORT", "8100"))
GW_SIP_PORT = int(ENV("MEDIA_GW_SIP_PORT", "5098"))
VOICE_TIMEOUT = float(ENV("VOICE_TIMEOUT_S", "2"))
PROMPTS_DIR = ENV("FS_PROMPTS_DIR", "/var/lib/freeswitch/prompts")
FS_RECORDINGS_DIR = ENV("FS_RECORDINGS_DIR", "/var/lib/freeswitch/recordings")
FS_VOICEMAIL_DIR = ENV("FS_VOICEMAIL_DIR", "/var/lib/freeswitch/storage/voicemail")
RECORDINGS_DIR = ENV("RECORDINGS_DIR", "/recordings")
DENIED_DIR = Path(ENV("NOTIFY_SPOOL_DIR") or Path(ENV("ZEN_DIR", "/zen")) / "notify-spool") / "no-recording"  # denials.py
PROMPT_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
LANG_RE = re.compile(r"^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$")
QUEUE_PROMPT_DIRS = (  # (as pbx-control sees it, as FreeSWITCH sees it): queue copy first, then the IVR's
    (Path(ENV("ZEN_DIR", "/zen")) / "queue" / "prompts", ENV("FS_QUEUE_DIR", "/etc/freeswitch/zen/queue") + "/prompts"),
    (Path(ENV("ZEN_DIR", "/zen")) / "ivr" / "prompts", ENV("FS_IVR_DIR", "/etc/freeswitch/zen/ivr") + "/prompts"),
)
SOUNDS_DIR = (Path(ENV("ZEN_DIR", "/zen")) / "sounds",  # built-in prompts, put there by pbx-provisioner
              ENV("FS_SOUNDS_DIR", "/etc/freeswitch/zen/sounds"))
ANNOUNCE_RETRY_S = 10.0  # an agent's phone is ringing for the caller: ask for the place in line again after this
QUEUE_MEDIA_DELAY = float(ENV("QUEUE_MEDIA_DELAY_S", "0.5"))  # let the hold music start before the intro
RING_ALL_MAX = 50
ESL_EVENTS = ("DTMF RELOADXML CHANNEL_HOLD CHANNEL_UNHOLD RECORD_START RECORD_STOP CHANNEL_CREATE CHANNEL_EXECUTE CHANNEL_PROGRESS CHANNEL_PROGRESS_MEDIA CHANNEL_ANSWER CHANNEL_BRIDGE "
              "CHANNEL_HANGUP_COMPLETE CHANNEL_EXECUTE_COMPLETE BACKGROUND_JOB CUSTOM zc::queue zc::emergency zc::ivr vm::maintenance zc::trunk "
              "sofia::gateway_state "
              "sofia::register sofia::unregister sofia::expire zc::feature zc::phone")
REG_EVENTS = ("sofia::register", "sofia::unregister", "sofia::expire")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
EXT_RE = re.compile(r"^[0-9]{3,6}$")
PICKUP_LEG_RE = re.compile(r"pickup/zcphone_([0-9]{3,6})_")  # app alert legs in a bridge (render.phone_offer, groups.py)
QUEUE_RE = re.compile(r"^80[0-9]{2}$")
QNAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9 _.-]{0,63}$")  # ACD queue name (handoff by name)
TOKEN_RE = re.compile(r"^[A-Za-z0-9_.:@-]{1,64}$")
AGENT_RE = re.compile(r"^[a-z][a-z0-9_-]{1,39}$")  # AI agent id (registry, migration 071)
NUMBER_RE = re.compile(r"^\+?[0-9]{2,20}$")
E164_RE = re.compile(r"^\+[1-9][0-9]{6,14}$")
CID_RE = re.compile(r"^\+?[0-9]{3,16}$")
NAME_RE = re.compile(r"^[\w\u0610-\u061a\u064b-\u065f\u0670 ._'-]{0,40}$")  # letters of any language, Arabic vowel marks
OUTBOX_MAX = 5000      # call events kept while NATS is away
OUTBOX_RETRY_S = 1.0   # first retry; doubles up to 15 s
SWEEP_S = 60           # how often calls are checked against FreeSWITCH
ALIVE_MAX = 200        # call ids per pbx.cmd.calls_alive
# Outbound routes. No carrier trunks yet: only the lab loopback trunk (dev/CI) is a route. Numbers starting
# with LAB_TRUNK_PREFIX go to the SIP UAS at LAB_TRUNK_TARGET (host:port); everything else is no_route.
LAB_TRUNK_PREFIX = ENV("LAB_TRUNK_PREFIX", "")
LAB_TRUNK_TARGET = ENV("LAB_TRUNK_TARGET", "")
DIAL_MAX_PER_TENANT = int(ENV("DIAL_MAX_PER_TENANT", "4"))   # concurrent call.cmd.dial calls per tenant
AMD_MAX_S = float(ENV("AMD_MAX_S", "6"))
CHECK_SYNC_EVENTS = {"check-sync", "check-sync;reboot=false", "check-sync;reboot=true", "resync"}
ENQUEUE_TIMEOUT = float(ENV("ENQUEUE_TIMEOUT_S", "2"))
HIDE_TELL_S = 2.0   # a recording that is not hidden after this long during a payment: the agent is told
# What FreeSWITCH may answer for these. Anything else, such as -ERR, must not pass for an unset variable.
MUST_KNOW = {"zc_pci_paused": ("true", "false", "_undef_"), "zc_pci_owner": ("true", "_undef_"),
             "zc_pci_joined": ("true", "_undef_"), "zc_rec_state": ("recording", "paused", "stopped", "_undef_")}
# Set on every leg that a payment holds. FreeSWITCH runs it a moment (10 frames) after it has connected the leg to another one,
# also while this service is down: the recording of that leg is muted, and one that begins there later starts muted.
STREAM_RETRY_S = 1  # between attempts to end a stream, or to ask for the streams, that got no answer
PAYMENT_HOOK = ("eval ${uuid_setvar(${bridge_uuid} zc_pci_paused true)}${uuid_setvar(${bridge_uuid} zc_pci_joined true)}"
                "${uuid_record(${bridge_uuid} mask ${uuid_getvar(${bridge_uuid} zen_recording)})}")
OWN_TRIES = 20  # half seconds in which the call that a transferred customer came from must end
HIDE_RETRY_S = 0.5  # first wait before a recording that a payment must not be on is masked again
DIRECTORY = Path(ENV("ZEN_DIR", "/zen")) / "directory"
TRUNKS_FILE = Path(ENV("ZEN_DIR", "/zen")) / "trunks.json"   # written by pbx-provisioner, no secrets (ADR 0014)
# Browser phones (the web console, JsSIP). mod_sofia sends a display update (UPDATE with
# P-Asserted-Identity) only to user agents on its allow-list (Polycom, Yealink, ...) unless the channel
# has update_ignore_ua, and only when the leg's sip_allow lists UPDATE; on a leg FreeSWITCH originated
# to the browser, sip_allow and sip_user_agent are not set. JsSIP accepts UPDATE.
BROWSER_UA_RE = re.compile(r"ZenConnect-Console|JsSIP", re.I)
JSSIP_ALLOW = "INVITE,ACK,CANCEL,BYE,UPDATE,MESSAGE,OPTIONS,REFER,INFO,NOTIFY"
# sofia gateway state -> sip_trunk_status.state (ADR 0014)
GW_STATES = {"REGED": "up", "TRYING": "registering", "REGISTER": "registering", "UNREGED": "down",
             "UNREGISTER": "down", "DOWN": "down", "FAILED": "failed", "FAIL_WAIT": "failed", "EXPIRED": "failed", "NOREG": "unknown"}
# trunk_events (028): kind -> severity; limit/CPS/failed-call events at most once a minute per trunk and kind
TRUNK_EVENT_SEVERITY = {"check_run": "warning", "up": "info", "registering": "info", "down": "warning", "register_failed": "error",
                        "auth_rejected": "error", "options_timeout": "warning", "limit_hit": "warning",
                        "cps_hit": "warning", "call_failed": "warning"}
TRUNK_EVENT_QUIET_S = 60
TRUNK_EVENT_KEEP_DAYS = 90
TRUNK_USAGE_S = 10
TRUNK_CHECK_S = 11.5  # trunk_check answers within 12 s


def safe_phrase(value):
    """Only short, printable reason text. Never keep message bodies, URI data or auth headers."""
    text = str(value or "").strip()
    if not text or not re.fullmatch(r"[a-zA-Z0-9 ()/.,_+-]{1,96}", text):
        return None
    if re.search(r"authorization|password|nonce|digest|bearer|token|secret|credential|api.key|[0-9]{5}|[A-Za-z0-9]{24}", text, re.I):
        return None
    return text


def sip_status(value):
    return int(value) if re.fullmatch(r"[1-6]\d\d", str(value or "")) else None


def call_signals(e, trunks, identity=False):
    """Report ESL facts, not guessed SIP replies. Correlate B legs to the owning A leg."""
    leg_id = e.get("Unique-ID") or ""
    call_id = e.get("variable_zc_a_uuid") or e.get("variable_originating_leg_uuid") or leg_id
    trunk_id = e.get("variable_zc_leg_trunk") or e.get("variable_zc_trunk_id") or None
    tid = tenant_of(e)
    if trunk_id:
        tr = trunks.get(trunk_id)
        if not tr or (tid and tr.get("tenant_id") != tid):
            return []
        tid = tr.get("tenant_id")
    if not all(UUID_RE.fullmatch(v or "") for v in (tid, call_id, leg_id)):
        return []
    leg = e.get("Call-Direction")
    if leg not in ("inbound", "outbound"):
        leg = "unknown"
    disp = e.get("variable_sip_hangup_disposition") or ""
    disp = disp if re.fullmatch("[a-z_]{1,48}", disp) else None
    q850 = as_int(e.get("variable_hangup_cause_q850"))
    q850 = q850 if 1 <= q850 <= 127 else None
    base = (tid, call_id, leg_id, trunk_id, leg)
    if identity:return [base]
    rows = []
    for method, key, phrase_key in (("INVITE", "sip_invite_failure_status", "sip_invite_failure_phrase"),
                                    ("termination", "sip_term_status", "sip_term_phrase")):
        status = sip_status(e.get("variable_" + key))
        if status:
            rows.append(base + (method, status, safe_phrase(e.get("variable_" + phrase_key)), disp, q850, key))
    if not rows and (disp or q850):
        rows.append(base + ("hangup", None, None, disp, q850, "channel_hangup"))
    return rows


class TrunkEvents:
    """trunk_events rows (028) as zen_pbx_provisioner (PG* environment); one connection, used from a
    worker thread. Without a database (PGPASSWORD unset) events are only logged."""

    def __init__(self):
        self.conn = None
        self.lock = threading.Lock()
        self.on = bool(ENV("PGPASSWORD"))

    def _conn(self):
        import psycopg  # only when a database is configured
        if self.conn is None or self.conn.closed:
            self.conn = psycopg.connect(
                f"host={ENV('PGHOST', '127.0.0.1')} port={ENV('PGPORT', '5432')} dbname={ENV('PGDATABASE', 'zenconnect')} "
                f"user={ENV('PGUSER', 'zen_pbx_provisioner')} password={ENV('PGPASSWORD', '')} connect_timeout=5",
                autocommit=True)
        return self.conn

    def _run(self, sql, args):
        with self.lock:
            try:
                with self._conn().cursor() as cur:
                    cur.execute(sql, args)
                    return cur.rowcount
            except Exception:
                if self.conn is not None:
                    try:
                        self.conn.close()
                    except Exception:  # noqa: BLE001
                        pass
                    self.conn = None
                raise

    def insert(self, tid, trunk_id, kind, detail=None, data=None):
        if not self.on:
            return 0
        # the trunk may be gone (deleted since): no row then (FK)
        return self._run("INSERT INTO trunk_events (tenant_id, trunk_id, kind, severity, detail, data) "
                         "SELECT %s, %s, %s, %s, %s, %s::jsonb WHERE EXISTS "
                         "(SELECT 1 FROM sip_trunks WHERE id = %s AND tenant_id = %s)",
                         (tid, trunk_id, kind, TRUNK_EVENT_SEVERITY[kind], (detail or None) and detail[:500],
                          json.dumps(data) if data is not None else None, trunk_id, tid))

    def write_signals(self, rows):
        if not self.on:
            return
        for row in rows:
            self._run("INSERT INTO zc_call_signals (tenant_id,call_uuid,leg_uuid,trunk_id,leg,method,sip_status,phrase,disposition,q850,source) "
                      "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING", row)

    def tidy(self):
        if not self.on:
            return 0
        self._run("DELETE FROM zc_call_signals WHERE at < now() - interval '7 days'", ())
        self._run("DELETE FROM trunk_samples WHERE at < now() - interval '7 days'", ())
        return self._run(f"DELETE FROM trunk_events WHERE at < now() - interval '{TRUNK_EVENT_KEEP_DAYS} days'", ())


def sip_options(host, port, transport, verify, timeout, source=None, addr=None, trace=None, trunk=None, monitor=False):
    """One OPTIONS to the carrier (blocking, run in a thread): (rtt_ms, status line) or (None, error).
    source: local address to send from (a trunk bound to a carrier interface, 050); addr: the address to
    connect to instead of resolving host (static peers; host still names the TLS certificate and URI)."""
    branch = "z9hG4bK" + uuid.uuid4().hex[:16]
    tag, callid = uuid.uuid4().hex[:10], uuid.uuid4().hex
    proto = {"udp": "UDP", "tcp": "TCP", "tls": "TLS"}[transport]
    uri = f"sip:{host}:{port}" + (f";transport={transport}" if transport != "udp" else "")
    def msg(local):
        return (f"OPTIONS {uri} SIP/2.0\r\nVia: SIP/2.0/{proto} {local};branch={branch};rport\r\n"
                f"Max-Forwards: 70\r\nFrom: <sip:check@{SIP_IP}>;tag={tag}\r\nTo: <{uri}>\r\n"
                f"Call-ID: {callid}\r\nCSeq: 1 OPTIONS\r\nUser-Agent: ZenConnect\r\nContent-Length: 0\r\n\r\n").encode()
    t0 = time.monotonic()
    try:
        dest = addr or host
        if transport == "udp":
            with socket.socket(socket.AF_INET6 if ":" in dest else socket.AF_INET, socket.SOCK_DGRAM) as so:
                so.settimeout(timeout)
                if source:
                    so.bind((source, 0))
                so.connect((dest, port))
                a = so.getsockname()
                request=msg(f"{a[0]}:{a[1]}")
                peer=so.getpeername()
                remote=f"{peer[0]}:{peer[1]}"
                local=f"{a[0]}:{a[1]}"
                so.send(request)
                if trace:trace.probe(trunk,proto,"sent",local,remote,request)
                t0 = time.monotonic()
                data = so.recv(4096)
        else:
            raw = socket.create_connection((dest, port), timeout=timeout,
                                           source_address=(source, 0) if source else None)
            try:
                so = raw
                if transport == "tls":
                    ctx = ssl.create_default_context()
                    if not verify:
                        ctx.check_hostname = False
                        ctx.verify_mode = ssl.CERT_NONE
                    so = ctx.wrap_socket(raw, server_hostname=host)
                so.settimeout(timeout)
                a = so.getsockname()
                t0 = time.monotonic()
                request=msg(f"{a[0]}:{a[1]}")
                peer=so.getpeername()
                remote=f"{peer[0]}:{peer[1]}"
                local=f"{a[0]}:{a[1]}"
                so.sendall(request)
                if trace:trace.probe(trunk,proto,"sent",local,remote,request)
                data = b""
                while b"\r\n\r\n" not in data:
                    chunk = so.recv(4096)
                    if not chunk:
                        break
                    data += chunk
            finally:
                raw.close()
        if trace and data:trace.probe(trunk,proto,"received",remote,local,data)
    except ssl.SSLCertVerificationError as e:
        return None, f"TLS certificate not accepted: {e.verify_message or e}"[:200]
    except ssl.SSLError as e:
        return None, f"TLS connection failed: {e.reason or e}"[:200]
    except socket.timeout:
        return None, "no reply to OPTIONS (timeout)"
    except OSError as e:
        return None, f"cannot connect: {e.strerror or e}"[:200]
    rtt = round((time.monotonic() - t0) * 1000)
    line = data.split(b"\r\n", 1)[0].decode(errors="replace")
    if not line.startswith("SIP/2.0 "):
        return None, "not a SIP reply"
    if monitor:
        headers = data.split(b"\r\n\r\n", 1)[0].decode(errors="replace")
        if not (re.match(r"^SIP/2.0 [2-6]\d\d\b", line)
                and re.search(r"(?im)^(?:Call-ID|i):[ \t]*" + re.escape(callid) + r"[ \t]*\r?$", headers)
                and re.search(r"(?im)^CSeq:[ \t]*1[ \t]+OPTIONS[ \t]*\r?$", headers)):
            return None, "no matching SIP response"
        return rtt, line[8:11]
    return rtt, safe_phrase(line[8:].strip()) or "response redacted"


CAUSES = {  # FreeSWITCH hangup cause -> bridge/originate failure code
    "NO_ANSWER": "no_answer", "NO_USER_RESPONSE": "no_answer", "ALLOTTED_TIMEOUT": "timeout",
    "RECOVERY_ON_TIMER_EXPIRE": "timeout", "USER_BUSY": "busy", "CALL_REJECTED": "rejected",
    "USER_NOT_REGISTERED": "unregistered", "SUBSCRIBER_ABSENT": "unregistered", "ORIGINATOR_CANCEL": "call_gone",
}


def wav_seconds(path):
    """Length of a PCM WAV file in seconds (header byte rate and data size), at least 0.5 s; 10 s if unreadable."""
    try:
        with open(path, "rb") as f:
            head = f.read(4096)
        if head[:4] != b"RIFF" or head[8:12] != b"WAVE":
            return 10.0
        i, rate, size = 12, 0, 0
        while i + 8 <= len(head):
            cid, n = head[i:i + 4], struct.unpack("<I", head[i + 4:i + 8])[0]
            if cid == b"fmt ":
                rate = struct.unpack("<I", head[i + 16:i + 20])[0]
            elif cid == b"data":
                size = n
                break
            i += 8 + n + (n & 1)
        return max(0.5, size / rate) if rate else 10.0
    except (OSError, struct.error):
        return 10.0


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def cmd_envelope(tid, typ, subject, data):
    """A CloudEvents request to another service."""
    return {"specversion": "1.0", "id": uuid7(), "type": typ, "source": SOURCE, "time": now_iso(), "tenantid": tid,
            "subject": subject, "datacontenttype": "application/json", "dataschema": f"{typ}/v1", "data": data}


def uuid7():
    ms = time.time_ns() // 1_000_000
    rnd = int.from_bytes(os.urandom(10), "big")
    v = ((ms & ((1 << 48) - 1)) << 80) | (0x7 << 76) | (((rnd >> 62) & 0xFFF) << 64) | (0b10 << 62) | (rnd & ((1 << 62) - 1))
    return str(uuid.UUID(int=v))


def ts(usec):
    try:
        v = int(usec or 0)
    except ValueError:
        return None
    return datetime.fromtimestamp(v / 1e6, tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z") if v > 0 else None


def as_int(v):
    try:
        return int(v or 0)
    except ValueError:
        return 0


VM_FIELDS = ("created_epoch", "read_epoch", "username", "domain", "folder", "path", "uuid", "cid-name", "cid-number", "message-len")


def epoch_iso(v):
    v = as_int(v)
    return datetime.fromtimestamp(v, tz=timezone.utc).isoformat().replace("+00:00", "Z") if v > 0 else None


def parse_vm_list(xml, ext, dom):
    """Messages from `vm_list <ext>@<dom> xml` (mod_voicemail writes one tag per line, values unescaped).
    Keeps only that box's messages; path relative to FS_VOICEMAIL_DIR (None if outside it). Newest first."""
    out = []
    for block in re.findall(r"<message>(.*?)</message>", xml or "", re.S):
        f = {}
        for k in VM_FIELDS:
            m = re.search(r"^\s*<" + re.escape(k) + r">(.*)</" + re.escape(k) + r">\s*$", block, re.M)
            f[k] = m.group(1).strip() if m else ""
        if f["username"] != ext or f["domain"] != dom or not UUID_RE.match(f["uuid"]):
            continue
        rel = None
        if f["path"].startswith(FS_VOICEMAIL_DIR + "/"):
            rel = f["path"][len(FS_VOICEMAIL_DIR) + 1:]
            if ".." in rel.split("/") or not re.search(r"\.(wav|mp3)$", rel):
                rel = None
        out.append({
            "id": f["uuid"], "folder": f["folder"] or "inbox",
            "created_at": epoch_iso(f["created_epoch"]), "read_at": epoch_iso(f["read_epoch"]),
            "caller_name": f["cid-name"] or None, "caller_number": f["cid-number"] or None,
            "duration_seconds": as_int(f["message-len"]), "path": rel,
        })
    out.sort(key=lambda m: m["created_at"] or "", reverse=True)
    return out


def caller_name(name, limit):
    """A caller name safe inside an originate variable: letters (with their marks) and digits of any language and
    a few signs. Quotes, commas, braces, control and text-direction characters are dropped."""
    out = "".join(c for c in str(name or "") if c.isalnum() or c in " _.[]@+-" or unicodedata.category(c) in ("Mn", "Mc"))
    return out[:limit].strip()


def tenant_of(e):
    return e.get("variable_zc_tenant_id") or e.get("variable_zen_tenant_id")


# ----------------------------------------------------------------------------- ESL
class Esl:
    """One event-socket connection: events in, api/bgapi/sendevent out (replies are serialised)."""

    def __init__(self, on_event):
        self.on_event = on_event
        self.reader = self.writer = None
        self.waiting = collections.deque()  # one Future per command sent, in order: FreeSWITCH answers in order
        self.lock = asyncio.Lock()
        self.jobs = {}
        self.on_connect = None

    async def frame(self):
        headers = {}
        while True:
            line = await self.reader.readline()
            if not line:
                raise ConnectionError("ESL closed")
            line = line.decode().rstrip("\r\n")
            if not line:
                if headers:
                    break
                continue
            k, _, v = line.partition(":")
            headers[k.strip()] = v.strip()
        body = b""
        if "Content-Length" in headers:
            body = await self.reader.readexactly(int(headers["Content-Length"]))
        return headers, body.decode()

    async def command(self, cmd, timeout=10):
        if not STATE["esl"]:
            raise ConnectionError("ESL not connected")
        async with self.lock:
            fut = asyncio.get_running_loop().create_future()
            # A command that timed out or was cancelled keeps its place in the line: its late reply is
            # dropped with it, instead of being read as the answer to the next command.
            self.waiting.append(fut)
            self.writer.write(f"{cmd}\n\n".encode())
            await self.writer.drain()
            return await asyncio.wait_for(fut, timeout)

    def on_reply(self, headers, body):
        if not self.waiting:
            log.warning("a FreeSWITCH reply without a command was dropped")
            return
        fut = self.waiting.popleft()
        if not fut.done():
            fut.set_result((headers, body))

    def drop_waiting(self):
        """The connection is gone: nothing sent on it will be answered."""
        waiting, self.waiting = self.waiting, collections.deque()
        self.jobs = {}  # results that will not come; their callers time out, as the calls may still be up
        for fut in waiting:
            if not fut.done():
                fut.set_exception(ConnectionError("ESL closed"))

    async def api(self, cmd):
        _, body = await self.command(f"api {cmd}")
        return body.strip()

    async def bgapi(self, cmd):
        loop = asyncio.get_running_loop()
        job, fut = str(uuid.uuid4()), loop.create_future()
        self.jobs[job] = fut  # our own id, known before the job runs: a fast result cannot arrive too early
        try:
            await self.command(f"bgapi {cmd}\nJob-UUID: {job}")
        except BaseException:
            self.jobs.pop(job, None)
            raise
        return fut

    async def run(self):
        while True:
            try:
                self.reader, self.writer = await asyncio.wait_for(
                    asyncio.open_connection(ENV("FS_ESL_HOST", "127.0.0.1"), int(ENV("FS_ESL_PORT", "8021"))), 5)
                await self.frame()
                self.writer.write(f"auth {ENV('FS_ESL_PASSWORD', '')}\n\n".encode())
                await self.writer.drain()
                h, _ = await self.frame()
                if not h.get("Reply-Text", "").startswith("+OK"):
                    raise RuntimeError("ESL auth failed")
                self.writer.write(f"event json {ESL_EVENTS}\n\n".encode())
                await self.writer.drain()
                await self.frame()
                STATE["esl"] = True
                log.info("connected to FreeSWITCH event socket")
                if self.on_connect:
                    self.on_connect()  # must not wait for replies: they are read below
                while True:
                    h, body = await self.frame()
                    ct = h.get("Content-Type")
                    if ct == "text/event-json":
                        e = json.loads(body)
                        if e.get("Event-Name") == "BACKGROUND_JOB":
                            fut = self.jobs.pop(e.get("Job-UUID"), None)
                            if fut and not fut.done():
                                fut.set_result(e.get("_body", ""))
                            continue
                        await self.on_event(e)  # handlers never block on ESL replies (they spawn tasks)
                    elif ct in ("command/reply", "api/response"):
                        self.on_reply(h, body)
                    elif ct == "text/disconnect-notice":
                        raise ConnectionError("ESL disconnect notice")
            except Exception as ex:  # noqa: BLE001
                STATE["esl"] = False
                self.drop_waiting()
                log.warning("ESL connection problem (%s); retrying in 3 s", ex)
                await asyncio.sleep(3)


# ----------------------------------------------------------------------------- service
class Call:
    def __init__(self, tid, direction, origin=None):
        self.tid, self.direction, self.origin = tid, direction, origin
        self.extensions = []
        self.consult_leg = None
        self.original_identity = {}
        self.answered_by = None
        self.first_bridge = None
        self.peer_ext = None     # the extension this A-leg is bridged to now (see call_parties)
        self.pickup_extension = None
        self.dialed = None       # agent-first call answered in the phone app: the number it is for
        self.dial = False        # placed by call.cmd.dial: the customer answers, not an extension
        self.app_answered = False  # answered by an application (queue, IVR, voicemail...), not by a bridge
        self.started = self.answered = False
        self.t0 = self.seen = time.time()  # first seen; last time FreeSWITCH was known to have it
        self.t_answered = None
        self.lock = asyncio.Lock()

    def add_ext(self, ext):
        if ext and EXT_RE.match(ext) and ext not in self.extensions:
            self.extensions.append(ext)


class Control:
    def __init__(self, nc, js):
        self.nc, self.js = nc, js
        self.esl = Esl(self.on_event)
        self.calls = {}          # A-leg uuid -> Call
        self.bridges = {}        # (tid, call_id, contact_id, attempt) -> reply (idempotency), until the call ends
        self.outbox = collections.deque()  # call events NATS has not taken yet, oldest first
        self.outbox_task = None
        self.agent_legs = {}     # actual FreeSWITCH channel UUID -> agent offer
        self.agent_offers = {}   # one pending originate per agent, possibly several registered devices
        self.orig_wait = {}      # originated leg uuid -> Future(ringing bool)
        self.tenants = {}        # tenant id -> sip domain (from the generated FreeSWITCH directory)
        self.pending_sync = {}   # (ext, domain) -> event string (deferred check-sync)
        self.payment_peers = {}  # call_id -> the other legs that its payment hides as well (zc_pci_legs in FreeSWITCH)
        self.paying = {}         # call_id -> {tid, ok, unsure}: a payment is being taken; whether its pause was
        # confirmed (None: before a restart, not known); the recordings that are not hidden after all
        self.streams = {}        # stream_id -> {call_id, tid, mode, leg, ai}
        self.hiding = {}         # (call_id, path) -> task that repeats masking a recording that a payment must not be on
        self.saying = {}         # call_id -> the last task that sends its call.payment_pause
        self.payment_tasks = set()  # agents' payment commands being carried out
        self.resuming = set()    # calls that a payment may hold though the marker does not say so: a pci_pause whose marker
                                 # is not confirmed, or a pci_resume that is not confirmed everywhere
        self.payment_locks = weakref.WeakValueDictionary()  # call_id -> Lock, while somebody uses it
        self.stream_legs = {}    # gateway leg uuid -> stream_id
        self.enqueue_opts = {}   # call_id -> extra queue.cmd.enqueue fields
        self.denials = denials.Denials(self, DENIED_DIR)  # calls that must not be recorded
        self.qmedia = {}         # call_id -> {tid, media, task, playing} while the caller waits in an ACD queue
        self.dials = {}          # call_id -> live call.cmd.dial call {tid, to, amd, on_answer, origin, dom}
        self.dial_ids = {}       # call_id -> time first used (duplicate_call_id), kept 24 h
        self.dial_replies = {}   # envelope id -> first reply (idempotent retries)
        self.held = {}           # call_id -> True while on hold (call.held / call.resumed once per change)
        self.bridged_to = {}     # A-leg call_id -> leg it is bridged to
        self.exec_wait = {}      # sendmsg event-uuid -> Future(CHANNEL_EXECUTE_COMPLETE event)
        self.ivr = ivr.Runtime(self)
        self.xs = extstatus.ExtStatus(self)   # extension status globals for call handling (023-025, 036)
        self.fc = featurecodes.FeatureCodes(self, uuid7, now_iso)  # *3 status, *62/*63, hot desking (048/049)
        self.phones = phonecalls.PhoneCalls(self)  # browser phone: page refresh, park
        self.vmr = vmretention.Retention(self, vmretention.Db(self.fc.db))  # voicemail retention (057)
        self.vmtext = voicemailtext.VoicemailText(  # voicemail to text (156)
            self, voicemailtext.Db(self.fc.db), queuenotify.FS_VOICEMAIL_DIR, cmd_envelope)
        self.registered = {}     # (tid, ext) -> a phone is registered (last state published)
        self.trunk_events = TrunkEvents()
        self.trunk_quiet = {}    # (trunk_id, kind, direction) -> time of the last limit/cps/call_failed row
        self.gw_wait = {}  # gateway -> pending register result queues
        self.signal_queue = asyncio.Queue(maxsize=1024)
        self.signal_writer = None
        self.callbacks = {}      # callback agent leg uuid -> {tid, contact_id, queue_id, attempt, answered, bridged}
        self.sip_ip = SIP_IP
        self.monitors = monitor.Monitors(self)   # supervisor listen / whisper / barge (ADR 0060)
        self.esl.on_connect = self.connected
        self.alerts = phonealerts.PhoneAlerts(self)  # push alerts for the calls placed from here
        self.app_first = {}      # agent-first leg uuid -> alert attempt, until a phone answers
        self.replaced = {}       # agent-first legs given up because the app answered instead (no events) -> its channel
        self.rings = {}          # agent-first call id -> several registered phones ringing at once (ring_phones)
        self.mailer = queuenotify.Mailer(self)   # queue notifications and voicemail e-mail (durable spool)

    # --- tenant directory
    def load_tenants(self):
        m = {}
        for f in DIRECTORY.glob("*.xml"):
            text = f.read_text()
            dom = re.search(r'<domain name="([^"]+)"', text)
            tid = re.search(r'name="zen_tenant_id" value="([^"]+)"', text)
            if dom and tid:
                m[tid.group(1)] = dom.group(1)
        self.tenants = m
        return m

    def extension_name(self, dom, ext):
        """Display name of a tenant extension from the generated directory (effective_caller_id_name)."""
        try:
            text = (DIRECTORY / f"{dom}.xml").read_text()
        except OSError:
            return None
        m = re.search(r'<user id="' + re.escape(ext) + r'">.*?name="effective_caller_id_name" value="([^"]*)"', text, re.S)
        return m.group(1) if m else None

    async def after_transfer_display(self, e):
        """After a blind transfer, tell a browser phone who it is now talking to (ADR 0004 section 4: agent
        desktop). The transferred leg is the A side of the new bridge."""
        try:
            # B's leg after a REFER (blind transfer) carries sip_refer_to. A browser phone's leg has an
            # aliased .invalid contact (JsSIP); the calling side also has the console's User-Agent.
            browser = ".invalid" in (e.get("Channel-Name") or "") or BROWSER_UA_RE.search(e.get("variable_sip_user_agent") or "")
            if not e.get("variable_sip_refer_to") or not browser:
                return
            leg = e.get("Bridge-A-Unique-ID") or e.get("Unique-ID")
            number = e.get("Other-Leg-Destination-Number") or e.get("Other-Leg-Callee-ID-Number") or ""
            if not EXT_RE.match(number) and not NUMBER_RE.match(number):
                return
            tid = tenant_of(e)
            name = (self.extension_name(self.domain(tid), number) if tid and EXT_RE.match(number) else None) \
                or e.get("Other-Leg-Callee-ID-Name") or number
            name = re.sub(r"[|\"<>\r\n]", "", name)[:60] or number
            await asyncio.sleep(0.3)  # let the bridge settle (answer/ACK) before the in-dialog UPDATE
            await self.esl.api(f"uuid_setvar {leg} update_ignore_ua true")
            ua = (await self.esl.api(f"uuid_getvar {leg} sip_user_agent")).strip()
            if not ua or ua == "_undef_":
                await self.esl.api(f"uuid_setvar {leg} sip_user_agent ZenConnect-Console")
            if "UPDATE" not in (await self.esl.api(f"uuid_getvar {leg} sip_allow")).upper():
                await self.esl.api(f"uuid_setvar {leg} sip_allow {JSSIP_ALLOW}")
            out = await self.esl.api(f"uuid_display {leg} {name}|{number}")
            log.info("display update after transfer: %s -> %s <%s> (%s)", leg, name, number, out[:20])
        except Exception as ex:  # noqa: BLE001
            log.error("display update failed: %s", ex)

    def trunks(self):
        """{trunk_id: {...}} from the provisioner's trunks.json (re-read when it changes)."""
        try:
            m = TRUNKS_FILE.stat().st_mtime
        except OSError:
            return {}
        if getattr(self, "_trunks_mtime", None) != m:
            try:
                self._trunks = json.loads(TRUNKS_FILE.read_text())
                self._trunks_mtime = m
            except (OSError, ValueError):
                return getattr(self, "_trunks", {})
        return self._trunks

    def outbound_trunk(self, tid, number):
        """(trunk_id, trunk, number to send) for an external number: outbound_prefix first (stripped),
        else the tenant's default outbound trunk; None if there is none."""
        mine = {k: v for k, v in self.trunks().items()
                if v["tenant_id"] == tid and v["enabled"] and v.get("allow_outbound", True)}
        digits = number.lstrip("+")
        for k, v in sorted(mine.items(), key=lambda kv: -len(kv[1].get("outbound_prefix") or "")):
            pre = v.get("outbound_prefix")
            if pre and digits.startswith(pre) and len(digits) > len(pre) + 6 and not number.startswith("+"):
                return k, v, digits[len(pre):]
        for k, v in mine.items():
            if v.get("is_default_outbound"):
                return k, v, number
        return None

    def domain(self, tid):
        return self.tenants.get(tid) or self.load_tenants().get(tid)

    # --- publishing
    async def publish(self, tid, kind, data, correlation):
        eid = uuid7()
        env = {"specversion": "1.0", "id": eid, "type": f"zc.call.{kind}", "source": SOURCE, "time": now_iso(),
               "tenantid": tid, "correlationid": correlation, "subject": f"call/{correlation}",
               "datacontenttype": "application/json", "dataschema": f"zc.call.{kind}/v1", "data": data}
        item = (f"zc.{tid}.call.{kind}", json.dumps(env, separators=(",", ":")).encode(), eid)
        if not self.outbox:  # events waiting go first, so a call's events keep their order
            try:
                await self.send_event(item)
                return
            except Exception as ex:  # noqa: BLE001
                log.warning("call event %s %s kept for retry (%s)", kind, correlation, type(ex).__name__)
        if len(self.outbox) >= OUTBOX_MAX:
            log.error("call event %s dropped: %d events are waiting for NATS", self.outbox.popleft()[0], OUTBOX_MAX)
        self.outbox.append(item)
        if self.outbox_task is None or self.outbox_task.done():
            self.outbox_task = asyncio.create_task(self.drain_outbox())

    async def send_event(self, item):
        subject, body, eid = item
        await self.js.publish(subject, body, headers={"Nats-Msg-Id": eid})  # same id on a retry: stored once
        STATE["published"] += 1
        log.info("published %s", subject)

    async def drain_outbox(self):
        wait = OUTBOX_RETRY_S
        while self.outbox:
            item = self.outbox[0]
            try:
                await self.send_event(item)
            except Exception:  # noqa: BLE001
                await asyncio.sleep(wait)
                wait = min(wait * 2, 15)
                continue
            wait = OUTBOX_RETRY_S
            if self.outbox and self.outbox[0] is item:
                self.outbox.popleft()

    # --- calls whose hangup was never seen (the event socket was down, FreeSWITCH restarted)
    async def alive(self, u):
        return (await self.esl.api(f"uuid_exists {u}")).strip() == "true"

    async def calls_alive(self, tid, req):
        """zc.<tid>.pbx.cmd.calls_alive {call_ids}: which of them still exist, so the ACD can free an agent
        whose call ended without it hearing. An error means unknown, never "gone"."""
        ids = req.get("call_ids")
        if not isinstance(ids, list) or len(ids) > ALIVE_MAX or not all(isinstance(x, str) and UUID_RE.match(x) for x in ids):
            return {"ok": False, "code": "invalid", "message": f"call_ids must list at most {ALIVE_MAX} call ids"}
        out = []
        for u in ids:
            call = self.calls.get(u)
            if (call is None or call.tid == tid) and await self.alive(u):
                out.append(u)
        return {"ok": True, "alive": out}

    async def sweep_calls(self, recheck=5):
        now, gone = time.time(), []
        for u, call in list(self.calls.items()):
            if await self.alive(u):
                call.seen = now
            elif now - call.t0 > SWEEP_S:
                gone.append(u)
        legs = [x for x, leg in list(self.agent_legs.items())
                if time.monotonic() - leg["t0"] > SWEEP_S and not await self.alive(x)]
        if not gone and not legs:
            return
        await asyncio.sleep(recheck)  # a hangup that is on its way is reported as usual
        for x in legs:
            if x in self.agent_legs:
                log.warning("agent leg %s is gone without a hangup event", x)
                await self.on_agent_leg({"Unique-ID": x, "Hangup-Cause": "NORMAL_CLEARING"}, "CHANNEL_HANGUP_COMPLETE")
        for u in gone:
            call = self.calls.get(u)
            if call:
                await self.call_lost(u, call)

    async def call_lost(self, u, call):
        async with call.lock:
            if self.calls.get(u) is not call:
                return
            log.warning("call %s is gone without a hangup event: closing it", u)
            now = time.time()
            end = now if now - call.seen < 2 * SWEEP_S + 10 else call.seen  # after a long gap: when it was last there
            try:
                if call.started:
                    await self.publish(call.tid, "ended", {
                        "call_id": u, "direction": call.direction, "extensions": list(call.extensions),
                        **call.original_identity, "ended_at": ts(int(end * 1e6)), "duration_sec": int(end - call.t0),
                        "billsec": max(0, int(end - call.t_answered)) if call.t_answered else 0,
                        "hangup_cause": "NORMAL_UNSPECIFIED", "reconciled": True}, u)
            finally:
                self.forget_call(u)

    def forget_call(self, u):
        for d in (self.calls, self.dials, self.enqueue_opts, self.held, self.bridged_to):
            d.pop(u, None)
        self.forget_bridges(u)

    def forget_bridges(self, u):
        for key in [k for k in self.bridges if k[1] == u]:
            self.bridges.pop(key, None)

    async def sweep_loop(self):
        while True:
            await asyncio.sleep(SWEEP_S)
            if not STATE["esl"]:
                continue
            try:
                await self.sweep_calls()
            except Exception as ex:  # noqa: BLE001
                log.warning("call sweep failed: %s", ex)

    def common(self, e, call):
        d = {
            "call_id": e.get("Unique-ID"),
            "sip_call_id": e.get("variable_sip_call_id"),
            "direction": call.direction,
            "caller_id_number": e.get("Caller-Caller-ID-Number"),
            "caller_id_name": e.get("Caller-Caller-ID-Name"),
            "destination_number": urllib.parse.unquote(e.get("Caller-Destination-Number") or "") or None,
            "extensions": list(call.extensions),
        }
        if call.dialed and phonealerts.RESUME_RE.match(d["destination_number"] or ""):
            d["destination_number"] = call.dialed  # answered in the phone app, whose own leg dialled *981*...
        if e.get("variable_zc_did"):
            d["did"] = e["variable_zc_did"]  # the number the caller dialled (carrier calls)
        if e.get("variable_zc_contact_id"):
            d["contact_id"] = e["variable_zc_contact_id"]
        if e.get("variable_zc_queue_id"):
            d["queue_id"] = e["variable_zc_queue_id"]
        if call.origin:
            d["origin"] = call.origin
        return d

    # --- FreeSWITCH events
    def a_leg(self, e):
        """Return the Call for an A-leg event, creating it on first sight; None for other legs."""
        u = e.get("Unique-ID")
        if u in self.calls:
            return self.calls[u]
        if u in self.replaced or self.alerts.ours(e):
            return None  # the phone app answering a call placed from here (phonealerts.py)
        tid = tenant_of(e)
        if not tid or not e.get("Channel-Name", "").startswith("sofia/internal/"):
            return None
        if e.get("variable_zc_originate") == "true":
            origin = None
            if e.get("variable_zc_origin_connector"):
                origin = {"connector": e["variable_zc_origin_connector"],
                          "record_id": e.get("variable_zc_origin_record_id")}
            call = Call(tid, "outbound", origin)
            call.dial = e.get("variable_zc_dial") == "true"
            call.add_ext(e.get("variable_zc_from_extension"))
        elif e.get("Call-Direction") == "inbound" and (e.get("variable_zc_did") or e.get("variable_sip_h_X-Zen-Trunk")):
            call = Call(tid, "inbound")  # a carrier call to one of the tenant's DIDs (ADR 0014)
        elif e.get("Call-Direction") == "inbound":
            call = Call(tid, "internal")  # placed by a tenant extension
            call.add_ext(e.get("variable_sip_from_user"))
        else:
            return None
        self.calls[u] = call
        return call

    async def drain_signals(self):
        while True:
            rows = await self.signal_queue.get()
            try:
                await asyncio.to_thread(self.trunk_events.write_signals, rows)
            except Exception as exc:
                log.warning("SIP diagnostics write failed (%s)", type(exc).__name__)
            finally:
                self.signal_queue.task_done()

    async def phone_alert(self, e, name, u):
        """Publish a transient offer only at an actual extension bridge, after
        DND, forwarding and busy checks. Never wait for push delivery on ESL."""
        app = e.get("Application")
        start = name == "CHANNEL_EXECUTE" and app in ("bridge", "limit_execute")
        stop = name in ("CHANNEL_HANGUP_COMPLETE", "CHANNEL_BRIDGE") or (
            name == "CHANNEL_EXECUTE_COMPLETE" and app in ("bridge", "limit_execute"))
        if not (start or stop):
            return
        active = self.__dict__.setdefault("_phone_alerts", {})
        if start:
            tid = e.get("variable_zc_tenant_id", "")
            attempt = e.get("variable_zc_phone_attempt", "")
            # one extension, or the ring group members this bridge rings (groups.py)
            exts = list(dict.fromkeys(PICKUP_LEG_RE.findall(e.get("Application-Data", ""))))
            if not (UUID_RE.fullmatch(tid) and UUID_RE.fullmatch(attempt) and exts
                    and e.get("variable_domain_name") == self.domain(tid)):
                return
            source = "group" if e.get("variable_zc_phone_source") == "group" else "direct"
            if active.get(u) == (tid, exts, attempt, source):
                return
            active[u] = (tid, exts, attempt, source)
        elif u in active:
            tid, exts, attempt, source = active.pop(u)
        else:
            return
        for ext in exts:
            data = {"extension": ext, "attempt": attempt, "ringing": start,
                    "seconds": min(120, as_int(e.get("variable_call_timeout")) or 30), "source": source}
            try:
                await self.publish_core(tid, "phone", "offer", data, "extension/" + ext)
            except Exception:
                log.warning("phone offer unavailable")

    def on_guarded_event(self, e, name, u):
        """What must not be heard or recorded, whichever leg the event is of. The rest of on_event returns early for the legs of
        agents and of ringing phones, and a connection is reported on its first leg only: that can be the agent's."""
        if name == "RECORD_START":
            path = e.get("Record-File-Path") or ""
            if self.denials.event(e):
                asyncio.create_task(self.denials.stop(u, path))
            if e.get("variable_zc_pci_paused") not in (None, "", "false") or u in self.resuming:
                asyncio.create_task(self.on_record_start(u, path))
        elif name == "CHANNEL_BRIDGE":
            a_id, b_id = e.get("Bridge-A-Unique-ID"), e.get("Bridge-B-Unique-ID")
            if a_id in self.agent_legs and b_id in self.calls:
                self.bridged_to[b_id] = a_id
            asyncio.create_task(self.payment_follows(a_id, b_id))
            self.denials.bridged(a_id, b_id)
            asyncio.create_task(self.agent_moved(a_id, b_id))
            self.monitors.bridged(a_id, b_id)

    async def on_event(self, e):
        name = e.get("Event-Name")
        u = e.get("Unique-ID")
        if e.get("variable_zc_phone_attempt") or u in getattr(self, "_phone_alerts", {}):
            await self.phone_alert(e, name, u)
        if name in ("CHANNEL_PROGRESS","CHANNEL_PROGRESS_MEDIA","CHANNEL_ANSWER","CHANNEL_BRIDGE","CHANNEL_CREATE") and getattr(self,"capture",None) and e.get("variable_sip_call_id") and e.get("Call-Direction")=="outbound":
            try:
                # Reuse the same verified leg identity before any BYE or final status arrives.
                early=call_signals(e,self.trunks(),identity=True)
                if early:self.capture.link(e,early[0])
            except Exception:
                pass
        if e.get("variable_zc_monitor_id"):  # a supervisor's leg: never a call of its own
            asyncio.create_task(self.monitors.on_leg(e, name))
            return
        self.on_guarded_event(e, name, u)
        if name == "CHANNEL_EXECUTE_COMPLETE":
            fut = self.exec_wait.pop(e.get("Application-UUID"), None)
            if fut and not fut.done():
                fut.set_result(e)
            return
        if name == "CUSTOM" and e.get("Event-Subclass") == "zc::ivr":
            self.ivr.start(e)
            return
        if name == "CUSTOM" and e.get("Event-Subclass") == "zc::feature":
            asyncio.create_task(self.fc.on_event(e))
            return
        if name == "CUSTOM" and e.get("Event-Subclass") == "zc::phone":
            asyncio.create_task(self.alerts.resume(e, tenant_of(e)))
            return
        if name == "RELOADXML":
            self.xs.reset()  # the dial plan's X-PRE-PROCESS defaults overwrote the ring-group globals
            return
        if name == "CUSTOM" and e.get("Event-Subclass") == "vm::maintenance":
            asyncio.create_task(self.xs.on_voicemail(e))
            return
        if name == "CHANNEL_CREATE" and u in self.replaced:  # the app answered before this phone had its channel
            asyncio.create_task(self.esl.api(f"uuid_kill {u} LOSE_RACE"))
        if self.rings and self.ring_event(e, name, u):
            return
        if u in self.app_first and self.app_first_event(e, name, u):
            return
        if name == "CHANNEL_HANGUP_COMPLETE":
            self.resuming.discard(u)
            self.paying.pop(u, None)
            self.payment_peers.pop(u, None)
            tid = tenant_of(e) or e.get("variable_zc_pci_tenant")
            if e.get("variable_zc_pci_followed") == "true" and tid:  # no call.ended comes for it
                self.say_payment(tid, {"call_id": u, "paused": False, "confirmed": True, "ended": True, "at": now_iso()})
            # Never block the phone event loop on a diagnostic write.
            if getattr(self, "signal_queue", None) is not None and self.trunk_events.on:
                try:
                    rows = call_signals(e, self.trunks())
                    if rows:
                        if not self.signal_writer or self.signal_writer.done():
                            self.signal_writer = asyncio.create_task(self.drain_signals())
                        self.signal_queue.put_nowait(rows)
                        if getattr(self,"capture",None):
                            self.capture.link(e,rows[0])
                except Exception as exc:
                    log.warning("SIP diagnostic skipped (%s)", type(exc).__name__)
            self.ivr.hangup(u)
            self.denials.forget(u)
            self.drop_queue_media(u)
            self.monitors.target_gone(u)
            self.forget_bridges(u)  # a repeated bridge command now gets call_gone
            if u in self.callbacks:
                asyncio.create_task(self.on_callback_hangup(e))
            if any(lg["call_id"] == u and not lg.get("answered")
                   for lg in (*self.agent_legs.values(), *self.agent_offers.values())):
                asyncio.create_task(self.cancel_agent_legs(u))  # the caller hung up: stop ringing the agents
        if name == "DTMF":
            if u in self.qmedia:
                asyncio.create_task(self.on_queue_dtmf(u, e.get("DTMF-Digit")))
            return
        if name in ("CHANNEL_HOLD", "CHANNEL_UNHOLD"):
            asyncio.create_task(self.on_hold(e, name == "CHANNEL_HOLD"))
            return
        # user/ can fork to a desk phone, multiple browser tabs and a mobile client.
        # FreeSWITCH assigns their UUIDs. Only accept our own outstanding, tenant-bound offer.
        offer = e.get("variable_zc_agent_offer")
        if offer and u and UUID_RE.fullmatch(u) and u not in self.agent_legs:
            leg = self.agent_offers.get(offer)
            if (leg and e.get("variable_zc_tenant_id") == leg["tid"]
                    and name in ("CHANNEL_CREATE", "CHANNEL_PROGRESS", "CHANNEL_PROGRESS_MEDIA", "CHANNEL_ANSWER")):
                self.agent_legs[u] = leg
                if leg.get("cancelled") or leg.get("app") or leg.get("group", {}).get("won"):
                    asyncio.create_task(self.esl.api(f"uuid_kill {u} LOSE_RACE"))
                    return
        if u in self.agent_legs:
            asyncio.create_task(self.on_agent_leg(e, name))
            return
        if u in self.orig_wait and name in ("CHANNEL_PROGRESS", "CHANNEL_PROGRESS_MEDIA", "CHANNEL_ANSWER",
                                             "CHANNEL_HANGUP_COMPLETE"):
            fut = self.orig_wait.pop(u)
            if not fut.done():
                fut.set_result(name != "CHANNEL_HANGUP_COMPLETE")
        if name == "CUSTOM" and e.get("Event-Subclass") == "sofia::gateway_state":
            for queue in self.gw_wait.get(e.get("Gateway") or "", []):
                if not queue.full():
                    queue.put_nowait(e)
            asyncio.create_task(self.on_gateway_state(e))
            return
        if name == "CUSTOM" and e.get("Event-Subclass") == "zc::trunk":
            asyncio.create_task(self.on_trunk_event(e))
            return
        if name == "CUSTOM" and e.get("Event-Subclass") in REG_EVENTS:
            asyncio.create_task(self.on_registration(e))
            return
        if name == "CUSTOM" and e.get("Event-Subclass") == "zc::queue":
            asyncio.create_task(self.on_queue(e))
            return
        if name == "CUSTOM" and e.get("Event-Subclass") == "zc::emergency":
            asyncio.create_task(self.on_emergency(e))
            return
        if name == "RECORD_START":
            return  # on_guarded_event
        if name == "RECORD_STOP":
            asyncio.create_task(self.on_record_stop(e))
            return
        if u in self.stream_legs:
            if name == "CHANNEL_HANGUP_COMPLETE":
                asyncio.create_task(self.on_stream_leg_end(e))
            return
        if name == "CHANNEL_BRIDGE":
            asyncio.create_task(self.after_transfer_display(e))
            a_id, b_id = e.get("Bridge-A-Unique-ID"), e.get("Bridge-B-Unique-ID")
            if a_id in self.callbacks:
                asyncio.create_task(self.on_callback_bridged(a_id))
            if a_id in self.calls:
                self.bridged_to[a_id] = b_id
            self.ivr.bridged(a_id)
            legs = [leg for leg in (a_id, b_id) if leg in self.calls]
            if legs:
                at = ts(e.get("Event-Date-Timestamp"))
                # Pickup connects two originating channels. The pickup code in
                # the far destination is not the person who answered.
                if len(legs) == 2:
                    for picker, original in ((a_id, b_id), (b_id, a_id)):
                        phone = self.calls[picker]
                        if phone.pickup_extension:
                            if phone.tid == self.calls[original].tid:
                                self.bridged_extension([original], phone.pickup_extension, at)
                            return
                    # An agent joined two calls: each now has whoever placed the other one, not the extension that was dialled.
                    placed = {leg: c.extensions[0] for leg in legs for c in [self.calls[leg]]
                              if c.direction != "inbound" and not c.dial and c.extensions}
                    if placed and all(self.calls[u].peer_ext for u in legs) and self.calls[a_id].tid == self.calls[b_id].tid:
                        for leg, far in ((a_id, b_id), (b_id, a_id)):
                            if far in placed:
                                self.bridged_extension([leg], placed[far], at)
                            else:
                                self.calls[leg].peer_ext = None  # an outside caller
                        return
                # On a consultation transfer FreeSWITCH can report the new
                # phone first and the original caller second. The destination
                # on the caller side is then the queue, not the new phone.
                peer = a_id if legs == [b_id] else b_id
                if len(legs) == 1 and peer:
                    self.bridged_to[legs[0]] = peer
                    # FreeSWITCH can make the consult phone the new A-leg.
                    # Report its UUID so the physical CDR can be joined by ID.
                    if b_id == legs[0] and a_id == peer:
                        self.calls[b_id].consult_leg = a_id
                if len(legs) == 1 and u == peer:
                    domain = (e.get("variable_dialed_domain") or "").lower()
                    tenant_domain = (self.domain(self.calls[legs[0]].tid) or "").lower()
                    other = e.get("variable_dialed_user") if domain and domain == tenant_domain else None
                else:
                    other = e.get("Other-Leg-Destination-Number")
                if other and EXT_RE.match(other):
                    self.bridged_extension(legs, other, at)
                elif peer:
                    asyncio.create_task(self.bridged_contact(legs, peer, at))
            return
        call = self.a_leg(e)
        if call is None:
            return
        if name == "CHANNEL_EXECUTE" and e.get("Application") == "pickup":
            ext = e.get("variable_zc_caller_ext", "")
            if (e.get("variable_zen_route") in ("directed_pickup", "group_pickup", "phone_resume")
                    and call.direction == "internal" and EXT_RE.fullmatch(ext) and ext in call.extensions):
                call.pickup_extension = ext
        asyncio.create_task(self.on_a_leg(e, name, u, call))

    def bridged_extension(self, legs, ext, at=None):
        """A tenant A-leg was bridged to extension `ext`: it rang there, and that extension answered it
        (unless the call was answered before the bridge, e.g. an ACD agent after the queue)."""
        for leg in legs:
            call = self.calls.get(leg)
            if call:
                call.add_ext(ext)
                call.peer_ext = ext
                if at and call.first_bridge is None and call.direction in ("internal", "inbound"):
                    call.first_bridge = (at, ext)
                if call.answered_by is None and not call.app_answered and call.direction in ("internal", "inbound"):
                    call.answered_by = ext

    async def bridged_contact(self, legs, b_id, at=None):
        """The far leg's number is not an extension. Phones whose registered contact user is not their
        extension (browser phones over WSS register a random user) show up like that: the leg's
        destination_number is the contact user. A leg dialled as user/<ext>@<domain> carries the
        extension as dialed_user, so ask FreeSWITCH for it (trunk legs have none)."""
        try:
            ext = await self.esl.api(f"uuid_getvar {b_id} dialed_user")
            dom = await self.esl.api(f"uuid_getvar {b_id} dialed_domain") if EXT_RE.match(ext or "") else ""
        except Exception as ex:  # noqa: BLE001
            log.debug("bridge %s: no dialed_user: %s", b_id, ex)
            return
        call = next((self.calls[leg] for leg in legs if leg in self.calls), None)
        if not call or not EXT_RE.match(ext or "") or (dom or "").lower() != (self.domain(call.tid) or "").lower():
            return
        self.bridged_extension(legs, ext, at)

    async def on_a_leg(self, e, name, u, call):
        async with call.lock:
            try:
                if not call.started and name in ("CHANNEL_CREATE", "CHANNEL_EXECUTE", "CHANNEL_ANSWER",
                                                 "CHANNEL_HANGUP_COMPLETE"):
                    if call.direction in ("internal", "inbound") and (name == "CHANNEL_CREATE" or (
                            name == "CHANNEL_EXECUTE" and not e.get("variable_zc_tenant_id"))):
                        return  # wait until the tenant context has routed it (tenant vars, outbound trunk set)
                    call.started = True
                    if call.direction == "internal" and (e.get("variable_zc_trunk_id") or e.get("variable_zc_emergency")):
                        call.direction = "outbound"  # an extension calling out through a trunk (ADR 0014)
                    d = self.common(e, call)
                    call.original_identity = {k: d[k] for k in ("caller_id_number", "caller_id_name", "destination_number") if d.get(k)}
                    d["started_at"] = ts(e.get("Caller-Channel-Created-Time"))
                    await self.publish(call.tid, "started", d, u)
                if not call.answered and (name == "CHANNEL_ANSWER" or (
                        name == "CHANNEL_HANGUP_COMPLETE" and as_int(e.get("Caller-Channel-Answered-Time")) > 0)):
                    call.answered, call.t_answered = True, time.time()
                    if call.direction == "internal" and (e.get("variable_zc_trunk_id") or e.get("variable_zc_emergency")):
                        call.direction = "outbound"
                    # a bridge that comes later (an ACD agent) did not answer this call
                    call.app_answered = name == "CHANNEL_ANSWER" and e.get("variable_current_application") not in (None, "", "bridge")
                    if name == "CHANNEL_ANSWER" and u in self.dials:
                        asyncio.create_task(self.dial_answered(u))
                    if name == "CHANNEL_ANSWER":
                        await asyncio.sleep(0.4)  # let CHANNEL_BRIDGE tell us which extension answered
                    if call.direction == "outbound" and not call.dial:
                        call.answered_by = call.extensions[0] if call.extensions else None
                    d = self.common(e, call)
                    d["answered_at"] = ts(e.get("Caller-Channel-Answered-Time"))
                    d["answered_by_extension"] = call.answered_by
                    await self.publish(call.tid, "answered", d, u)
                if name == "CHANNEL_HANGUP_COMPLETE":
                    d = self.common(e, call)
                    d.update({
                        "ended_at": ts(e.get("Caller-Channel-Hangup-Time")) or now_iso(),
                        "duration_sec": as_int(e.get("variable_duration")),
                        "billsec": as_int(e.get("variable_billsec")),
                        "hangup_cause": e.get("Hangup-Cause") or e.get("variable_hangup_cause"),
                        "recording": bool(e.get("variable_zen_recording")),
                    })
                    if call.first_bridge:
                        d["bridge_at"], d["bridge_extension"] = call.first_bridge
                    if call.consult_leg:
                        d["consult_leg_id"] = call.consult_leg
                        d.update(call.original_identity)
                    await self.publish(call.tid, "ended", d, u)
                    self.forget_call(u)
                    try:
                        self.mailer.missed_call(call, e, d)
                    except Exception as exc:  # notification failure must never impair call cleanup
                        log.warning("missed call alert failed: %s", type(exc).__name__)
            except Exception as ex:  # noqa: BLE001
                log.error("call event %s failed: %s", name, ex)
                if name == "CHANNEL_HANGUP_COMPLETE":
                    self.forget_call(u)

    def hold_target(self, u):
        """(tid, call_id, extension) for a hold event on a tenant A-leg or on its ACD agent leg."""
        leg = self.agent_legs.get(u)
        if leg:
            return leg["tid"], leg["call_id"], leg["extension"]
        call = self.calls.get(u)
        if call:
            ext = next((lg["extension"] for lg in self.agent_legs.values() if lg["call_id"] == u and lg.get("answered")), None)
            if ext is None and call.extensions:
                ext = call.extensions[-1]
            return call.tid, u, ext
        # the other side of a bridged A-leg (extension-to-extension calls): the call is its bridge partner
        for cid, call in self.calls.items():
            if cid != u and self.bridged_to.get(cid) == u:
                return call.tid, cid, None
        return None

    async def on_hold(self, e, held):
        try:
            t = self.hold_target(e.get("Unique-ID"))
            if not t:
                return
            tid, call_id, ext = t
            if self.held.get(call_id, False) == held:
                return  # both legs (or a re-INVITE) report the same change
            self.held[call_id] = held
            d = {"call_id": call_id}
            if ext:
                d["extension"] = ext
            await self.publish(tid, "held" if held else "resumed", d, call_id)
        except Exception as ex:  # noqa: BLE001
            log.error("hold event failed: %s", ex)

    @staticmethod
    def gateway_error(e, state, host=None):
        """A readable reason for the console, e.g. "403 Forbidden from carrier"."""
        code, phrase = str(sip_status(e.get("Status")) or ""), safe_phrase(e.get("Phrase")) or ""
        if state in ("up", "registering", "unknown") or (state == "down" and not code):
            return None
        # reasons the edge words itself (kamailio PBX_REGISTER_FAILED / RELAY)
        if phrase == "cannot resolve host":
            return f"cannot resolve host {host}" if host else phrase
        if phrase.endswith("cannot connect") and host:
            return f"{phrase} to {host}"[:200]
        if phrase.startswith(("TLS connection failed", "cannot connect")):
            return phrase[:200]
        if "no response from carrier" in phrase.lower():
            return "no response from carrier (timeout)"
        if code == "478" or "unresolvable" in phrase.lower():
            return f"cannot resolve host {host}" if host else "cannot resolve the carrier's host"
        if code.isdigit() and code not in ("408", "503") or (code == "503" and phrase and phrase != "Service Unavailable"):
            return f"{code} {phrase or 'error'} from carrier"[:200]
        if code == "408" or "timeout" in phrase.lower() or not code:
            return "no response from carrier (timeout)"
        return f"{code} {phrase}".strip()[:200] or "registration failed"

    async def on_gateway_state(self, e):
        gw = e.get("Gateway") or ""
        if not gw.startswith("zt_"):
            return
        trunk_id = gw[3:]
        tr = self.trunks().get(trunk_id)
        if not tr:
            return
        raw = e.get("State") or ""
        state = GW_STATES.get(raw, "unknown")
        if raw == "NOREG":  # ip-mode trunk: OPTIONS ping tells whether the carrier answers
            ping = (e.get("Ping-Status") or "").upper()
            state = "up" if ping == "UP" else "down" if ping == "DOWN" else "unknown"
        err = self.gateway_error(e, state, tr.get("host"))
        if raw == "DOWN" and not err:
            err = "carrier not reachable (gateway down)"
        if state == "failed" and not err:
            err = "carrier did not accept the registration"
        if state == "down" and raw == "NOREG":
            err = "carrier does not answer OPTIONS"
        last = getattr(self, "_gw_last", {})
        self._gw_last = last
        prev = last.get(trunk_id)
        if raw == "FAIL_WAIT" and not e.get("Status") and prev and prev[0] == "failed":
            err = prev[1]  # waiting to retry after the failure just reported: keep its reason
        if last.get(trunk_id) == (state, err):
            return
        last[trunk_id] = (state, err)
        await self.publish_domain(tr["tenant_id"], "pbx", "trunk.status",
                                  {"trunk_id": trunk_id, "state": state, "last_error": err}, trunk_id)
        log.info("trunk %s (%s): %s%s", trunk_id, raw, state, f" - {err}" if err else "")
        kind = {"up": "up", "registering": "registering", "down": "down", "failed": "register_failed"}.get(state)
        if raw == "NOREG" and state == "down":
            kind = "options_timeout"
        if kind == "register_failed" and (e.get("Status") or "") in ("401", "403", "407"):
            kind = "auth_rejected"
        if kind:
            await self.trunk_event(tr["tenant_id"], trunk_id, kind, err,
                                   {"gateway_state": raw, "sip_code": sip_status(e.get("Status")),
                                    "phrase": safe_phrase(e.get("Phrase")), "method": "OPTIONS" if raw=="NOREG" else "REGISTER"})

    # --- trunk health (028): trunk_events, trunk_check, trunk.usage
    async def trunk_event(self, tid, trunk_id, kind, detail=None, data=None):
        if kind in ("limit_hit", "cps_hit", "call_failed"):
            now = time.monotonic()
            key = (trunk_id, kind, (data or {}).get("direction"))
            if now - self.trunk_quiet.get(key, -1e9) < TRUNK_EVENT_QUIET_S:
                return
            self.trunk_quiet[key] = now
        try:
            await asyncio.get_running_loop().run_in_executor(None, self.trunk_events.insert, tid, trunk_id, kind, detail, data)
            log.info("trunk event %s %s%s", trunk_id, kind, f" - {detail}" if detail else "")
        except Exception as ex:  # noqa: BLE001
            log.error("trunk event %s %s not written: %s", trunk_id, kind, ex)

    async def on_trunk_event(self, e):
        """zc::trunk from the dialplan (limit_hit, cps_hit) or zc_cdr.lua (call_failed)."""
        kind, trunk_id = e.get("zc_kind") or "", e.get("zc_trunk") or ""
        tr = self.trunks().get(trunk_id)
        if kind not in ("limit_hit", "cps_hit", "call_failed") or not tr:
            return
        way = "incoming" if e.get("zc_direction") == "inbound" else "outgoing"
        if kind == "limit_hit":
            caps = ", ".join(f"{k} {tr[k]}" for k in ("max_channels", "max_inbound" if way == "incoming" else "max_outbound")
                             if tr.get(k))
            detail = f"{way} call refused: the trunk is at its channel limit ({caps})"
        elif kind == "cps_hit":
            detail = f"outgoing call refused: more than {tr.get('max_cps')} new calls per second"
        else:
            detail = f"outgoing call failed: {e.get('zc_sip_code') or '?'} ({e.get('zc_cause') or 'no cause'})"
        data = {"direction": e.get("zc_direction") or None}
        if kind == "call_failed":
            data.update(sip_code=as_int(e.get("zc_sip_code")) or None, cause=e.get("zc_cause") or None)
        await self.trunk_event(tr["tenant_id"], trunk_id, kind, detail, data)

    async def trunk_tidy_loop(self):
        await asyncio.sleep(60)
        while True:
            try:
                n = await asyncio.get_running_loop().run_in_executor(None, self.trunk_events.tidy)
                if n:
                    log.info("removed %d trunk events older than %d days", n, TRUNK_EVENT_KEEP_DAYS)
            except Exception as ex:  # noqa: BLE001
                log.error("trunk event housekeeping failed: %s", ex)
            await asyncio.sleep(86400)

    async def trunk_usage_loop(self):
        """zc.<tid>.pbx.trunk.usage every 10 s: calls in and out per trunk (the dialplan's limit counters)."""
        while True:
            await asyncio.sleep(TRUNK_USAGE_S)
            if not STATE["esl"]:
                continue
            try:
                per = {}
                for trunk_id, tr in sorted(self.trunks().items()):
                    if not tr.get("enabled") or not UUID_RE.match(trunk_id):
                        continue
                    n_in = as_int(await self.esl.api(f"limit_usage hash zc_trunk_in {trunk_id}"))
                    n_out = as_int(await self.esl.api(f"limit_usage hash zc_trunk_out {trunk_id}"))
                    per.setdefault(tr["tenant_id"], []).append({"trunk_id": trunk_id, "in": n_in, "out": n_out})
                for tid, rows in per.items():
                    await self.publish_core(tid, "pbx", "trunk.usage", {"trunks": rows}, "trunks")
            except Exception as ex:  # noqa: BLE001
                log.warning("trunk usage failed: %s", ex)

    async def trunk_check(self, tid, req):
        trunk_id = str(req.get("trunk_id") or "")
        if not UUID_RE.match(trunk_id):
            return {"ok": False, "code": "invalid", "message": "trunk_id must be a lower-case UUID"}
        tr = self.trunks().get(trunk_id)
        if not tr or tr.get("tenant_id") != tid:
            return {"ok": False, "code": "not_found", "message": "no such trunk"}
        if not tr.get("enabled"):
            return {"ok": False, "code": "disabled", "message": "Trunk disabled. No traffic sent."}
        if tr.get("local_bind") and tr.get("carrier") != "ready":
            # a trunk on a carrier interface sends nothing while it is disabled or its address is missing
            why = ("the trunk is disabled" if not tr.get("enabled")
                   else f"local address {tr['local_bind']} is not a carrier interface on this appliance")
            return {"ok": False, "dns": {"ok": False, "addresses": [], "static": True}, "options_rtt_ms": None,
                    "register": None, "message": f"{why}: nothing was sent"}
        if tr.get("local_bind"):
            from trunkmonitor import bound_interface
            try:
                _, _, error = await asyncio.to_thread(bound_interface, tr["local_bind"], tr["peer_addresses"][0])
            except Exception:
                error = "Unable to verify carrier route"
            if error:
                return {"ok": False, "dns": {"ok": bool(tr.get("peer_addresses")), "addresses": tr.get("peer_addresses") or [], "static": True},
                        "options_rtt_ms": None, "register": None, "message": error + " No traffic sent."}
        try:
            return await asyncio.wait_for(self._trunk_check(trunk_id, tr), TRUNK_CHECK_S)
        except asyncio.TimeoutError:
            return {"ok": False, "dns": {"ok": False, "addresses": [], "error": "check timed out"},
                    "options_rtt_ms": None, "register": None, "message": "the check did not finish in time"}

    async def _trunk_check(self, trunk_id, tr):
        loop = asyncio.get_running_loop()
        transport = tr.get("transport") or "udp"
        host = tr.get("outbound_proxy") or tr["host"]
        port = (tr.get("outbound_proxy_port") if tr.get("outbound_proxy") else tr.get("port")) \
            or (5061 if transport == "tls" else 5060)
        reg = tr.get("auth_mode") == "register" and tr.get("register") and tr.get("enabled")
        reg_task = asyncio.create_task(self._register_check(tr["gateway"])) if reg else None
        if tr.get("local_bind"):
            # carrier interface (050): static peers instead of DNS, sent from the bound address, first peer
            peers = list(tr.get("peer_addresses") or [])
            port = tr.get("port") or (5061 if transport == "tls" else 5060)
            dns = {"ok": bool(peers), "addresses": peers, "static": True}
            rtt, opt = await loop.run_in_executor(None, sip_options, tr["host"], int(port), transport,
                                                  bool(tr.get("tls_verify", True)), 4.0, tr["local_bind"], peers[0], getattr(self,"capture",None), trunk_id)
            register = await reg_task if reg_task else None
            parts = [f"OPTIONS from {tr['local_bind']} to {peers[0]} answered in {rtt} ms ({opt})" if rtt is not None
                     else f"OPTIONS from {tr['local_bind']} to {peers[0]}: {opt}"]
            if register is not None:
                parts.append("registered" if register["ok"] else f"registration failed: {register['reason']}")
            ok = register["ok"] if register is not None else rtt is not None
            return {"ok": ok, "dns": dns, "options_rtt_ms": rtt, "options_status": safe_phrase(opt) if rtt is not None else None, "register": register,
                    "message": "; ".join(parts)[:300]}
        dns = {"ok": False, "addresses": []}
        try:
            infos = await asyncio.wait_for(loop.getaddrinfo(host, port, type=socket.SOCK_STREAM), 3)
            dns["addresses"] = list(dict.fromkeys(i[4][0] for i in infos))
            dns["ok"] = bool(dns["addresses"])
        except asyncio.TimeoutError:
            dns["error"] = f"cannot resolve {host} (timeout)"
        except OSError as e:
            dns["error"] = f"cannot resolve {host}: {e.strerror or e}"[:200]
        rtt, opt = None, None
        if dns["ok"]:
            # TLS: the certificate is checked against the host name when the trunk verifies TLS
            target = host if transport == "tls" else dns["addresses"][0]
            rtt, opt = await loop.run_in_executor(None, sip_options, target, int(port), transport,
                                                  bool(tr.get("tls_verify", True)), 4.0, None, None, getattr(self,"capture",None), trunk_id)
        register = await reg_task if reg_task else None
        parts = [dns.get("error")] if not dns["ok"] else []
        if dns["ok"]:
            parts.append(f"OPTIONS answered in {rtt} ms ({opt})" if rtt is not None else f"OPTIONS: {opt}")
        if register is not None:
            parts.append("registered" if register["ok"] else f"registration failed: {register['reason']}")
        ok = dns["ok"] and (register["ok"] if register is not None else rtt is not None)
        return {"ok": ok, "dns": dns, "options_rtt_ms": rtt, "options_status": safe_phrase(opt) if rtt is not None else None, "register": register, "message": "; ".join(parts)[:300]}

    async def _register_check(self, gw):
        # Subscribe before requesting registration. A fast gateway can answer during esl.api.
        events = asyncio.Queue(maxsize=32)
        listeners = self.gw_wait.setdefault(gw, [])
        listeners.append(events)
        try:
            async with asyncio.timeout(8):
                out = await self.esl.api(f"sofia profile internal register {gw}")
                if "Invalid gateway" in out or out.startswith("-ERR"):
                    return {"ok": False, "code": None, "reason": "the gateway is not loaded"}
                while True:
                    e = await events.get()
                    raw = e.get("State") or ""
                    code = sip_status(e.get("Status"))
                    if raw == "REGED":
                        return {"ok": True, "code": code, "reason": safe_phrase(e.get("Phrase")) or "registered"}
                    if raw in ("FAILED","FAIL_WAIT","UNREGED","EXPIRED","DOWN"):
                        return {"ok": False, "code": code, "reason": self.gateway_error(e,"failed") or raw.lower()}
        except asyncio.TimeoutError:
            return {"ok": False, "code": None, "reason": "no answer to REGISTER (timeout)"}
        finally:
            listeners.remove(events)
            if not listeners:
                self.gw_wait.pop(gw, None)

    # --- phone registrations (presence)
    def tenant_of_domain(self, dom):
        for tid, d in self.tenants.items():
            if d == dom:
                return tid
        for tid, d in self.load_tenants().items():
            if d == dom:
                return tid
        return None

    async def on_registration(self, e):
        """A phone registered, unregistered or expired: publish when the extension's state changes."""
        try:
            ext = e.get("from-user") or e.get("username") or e.get("user") or ""
            dom = e.get("from-host") or e.get("realm") or e.get("host") or ""
            if not EXT_RE.match(ext) or not dom:
                return
            tid = self.tenant_of_domain(dom)
            if not tid:
                return
            if e.get("Event-Subclass") != "sofia::register":
                await asyncio.sleep(0.3)  # let mod_sofia remove the row before asking
            # Another phone may still be registered on the extension: ask rather than trust the event.
            out = (await self.esl.api(f"sofia_contact */{ext}@{dom}")).strip()
            on = bool(out) and not out.startswith("error/") and not out.startswith("-ERR")
            if self.registered.get((tid, ext)) == on:
                return
            self.registered[(tid, ext)] = on
            await self.publish_core(tid, "pbx", "registration.changed", {"extension": ext, "registered": on}, f"extension/{ext}")
            log.info("extension %s@%s %s", ext, dom, "registered" if on else "unregistered")
        except Exception as ex:  # noqa: BLE001
            log.error("registration event failed: %s", ex)

    async def registrations(self, tid, req):
        dom = self.domain(tid)
        if not dom:
            return {"ok": False, "code": "unknown_tenant", "message": "this tenant has no phone system domain"}
        out = await self.esl.api("show registrations as json")
        try:
            rows = json.loads(out).get("rows") or []
        except ValueError:
            return {"ok": False, "code": "failed", "message": out.strip()[:120]}
        exts = sorted({r.get("reg_user") for r in rows
                       if (r.get("realm") or "").lower() == dom.lower() and EXT_RE.match(r.get("reg_user") or "")})
        for (t, ext) in [k for k in self.registered if k[0] == tid]:
            self.registered[(t, ext)] = ext in exts
        for ext in exts:
            self.registered[(tid, ext)] = True
        return {"ok": True, "extensions": exts}

    async def publish_core(self, tid, domain, kind, data, subject):
        """A live fact nobody needs to replay (core NATS, no stream)."""
        env = {"specversion": "1.0", "id": uuid7(), "type": f"zc.{domain}.{kind}", "source": SOURCE, "time": now_iso(),
               "tenantid": tid, "subject": subject, "datacontenttype": "application/json",
               "dataschema": f"zc.{domain}.{kind}/v1", "data": data}
        await self.nc.publish(f"zc.{tid}.{domain}.{kind}", json.dumps(env, separators=(",", ":")).encode())

    async def publish_domain(self, tid, domain, kind, data, correlation):
        eid = uuid7()
        env = {"specversion": "1.0", "id": eid, "type": f"zc.{domain}.{kind}", "source": SOURCE, "time": now_iso(),
               "tenantid": tid, "correlationid": correlation, "subject": f"{kind.split('.')[0]}/{correlation}",
               "datacontenttype": "application/json", "dataschema": f"zc.{domain}.{kind}/v1", "data": data}
        await self.js.publish(f"zc.{tid}.{domain}.{kind}", json.dumps(env, separators=(",", ":")).encode(),
                              headers={"Nats-Msg-Id": eid})

    async def on_agent_leg(self, e, name):
        leg = self.agent_legs.get(e["Unique-ID"])
        if not leg:
            return
        try:
            if name in ("CHANNEL_PROGRESS", "CHANNEL_PROGRESS_MEDIA"):
                if not leg["ringing"].done():
                    leg["ringing"].set_result(True)
            elif name == "CHANNEL_ANSWER":
                # Only the endpoint selected by the originate job can win a fork.
                if leg.get("offer") and not leg.get("winner"):
                    return
                if leg.get("winner", e["Unique-ID"]) != e["Unique-ID"] or leg.get("answered"):
                    return
                if leg.get("cancelled"):
                    await self.esl.api(f"uuid_kill {e['Unique-ID']} LOSE_RACE")
                    return
                await self.agent_answered(leg, e["Unique-ID"])
            elif name == "CHANNEL_HANGUP_COMPLETE":
                self.agent_legs.pop(e["Unique-ID"], None)
                if leg.get("offer") and leg.get("winner") != e["Unique-ID"]:
                    # Another device can still answer. The job reports aggregate failure.
                    return
                left = self.calls.get(leg["call_id"])
                if leg.get("joined") and left and left.peer_ext == leg["extension"]:
                    left.peer_ext = None  # the agent is off the call, which may go on elsewhere
                # After transfer the caller can outlive the agent leg. Keep the
                # call itself alive and let the ACD finish just this contact.
                if leg.get("joined") and leg["call_id"] in self.calls and leg.get("contact_id"):
                    await self.publish(leg["tid"], "agent_released", {
                        "call_id": leg["call_id"], "contact_id": leg["contact_id"],
                        "queue_id": leg["queue_id"], "extension": leg["extension"],
                    }, leg["call_id"])
                if not leg.get("answered"):
                    if not leg["ringing"].done():
                        leg["ringing"].set_result(False)
                    if not leg.get("cancelled"):  # cancelled by the ACD (cancel_bridge / re-offer): not a failure
                        await self.bridge_failed(leg, "no_answer" if leg.get("app")  # the app left before it was connected
                                                 else CAUSES.get(e.get("Hangup-Cause", ""), "rejected"))
        except Exception as ex:  # noqa: BLE001
            log.error("agent leg event failed: %s", ex)

    async def agent_answered(self, leg, leg_id):
        """An agent's phone answered an offer: the first of a round gets the caller."""
        group = leg.get("group")
        if group is not None and group["won"]:
            # ring_all: another agent answered first; this leg lost the race
            leg["cancelled"] = True
            await self.esl.api(f"uuid_kill {leg_id} LOSE_RACE")
            return
        if group is not None:
            group["won"] = True  # set before any await: one winner per round
        leg["answered"] = True
        await self.end_alert(leg)
        if not leg["ringing"].done():
            leg["ringing"].set_result(True)
        if group is not None:
            await self.drop_offers([x for x in self.open_offers() if x is not leg and x.get("group") is group], "LOSE_RACE")
        await self.stop_queue_media(leg["call_id"])
        # The caller goes first: uuid_bridge makes the first leg the originator, and mod_cdr_pg_csv
        # (legs=a) skips legs that have one. With the agent leg first, the caller's A-leg lost its
        # cdrs row and the agent leg was written instead (call_uuid != call_id).
        out = await self.esl.api(f"uuid_bridge {leg['call_id']} {leg_id}")
        if out.startswith("+OK"):
            call = self.calls.get(leg["call_id"])
            if call:
                call.add_ext(leg["extension"])
                call.peer_ext = leg["extension"]
            # A fast queue pickup can precede the delayed answered event.
            # Give recording consumers the same policy inputs in either order.
            context = {"direction": call.direction, "extensions": list(call.extensions)} if call else {}
            leg["joined"] = True
            await self.publish(leg["tid"], "bridged", {
                **context,
                "call_id": leg["call_id"], "contact_id": leg["contact_id"], "queue_id": leg["queue_id"],
                "attempt": leg["attempt"], "extension": leg["extension"], "agent_leg_id": leg_id,
                "ring_seconds": round(time.monotonic() - leg["t0"], 1)}, leg["call_id"])
        else:
            await self.esl.api(f"uuid_kill {leg_id}")
            await self.bridge_failed(leg, "call_gone")

    def open_offers(self):
        """Every offer to an agent that nobody has answered: ringing devices, not yet created ones, or only the app."""
        legs = {id(leg): leg for leg in (*self.agent_offers.values(), *self.agent_legs.values())}
        return [leg for leg in legs.values() if not leg.get("answered")]

    async def drop_offers(self, legs, cause):
        """End these offers on every device and in the app."""
        for leg in legs:  # all of them before any await: none can be answered from here
            leg["cancelled"] = True
            if leg.pop("app_only", False):
                self.agent_offers.pop(leg["offer"], None)  # its originate job is over already
        for leg in legs:
            await self.end_alert(leg)
            for u in [u for u, x in self.agent_legs.items() if x is leg]:
                await self.esl.api(f"uuid_kill {u} {cause}")

    async def end_alert(self, leg):
        if leg.get("alert"):
            await self.alerts.stop(leg.pop("alert"))

    async def alert_agent(self, offer, leg, ring):
        """Alert the agent's phone app as well. Then phones that are off or asleep do not end the offer: the app may
        still answer until the ring time is over (leg["app_only"], the offer stays in agent_offers)."""
        call = self.calls.get(leg["call_id"])
        campaign = call and (call.dial or (call.origin or {}).get("connector") == "dialer")

        async def take(app):
            if (self.agent_offers.get(offer) is not leg or leg.get("winner") or leg.get("cancelled") or leg.get("failed")
                    or (leg.get("group") or {}).get("won")):
                return False
            # Before any await: the app is the one winner of this offer, whatever its devices do from here.
            leg["winner"], leg["app"] = app, True
            devices = [u for u, x in self.agent_legs.items() if x is leg]
            self.agent_legs[app] = leg
            if leg.pop("app_only", False):
                self.agent_offers.pop(offer, None)  # else when the originate job ends
            ids = "".join(f";{var}={leg[k]}" for k, var in (("contact_id", "zc_contact_id"), ("queue_id", "zc_queue_id"))
                          if leg.get(k))
            await self.esl.api(f"uuid_setvar_multi {app} dialed_user={leg['extension']};"
                               f"dialed_domain={self.domain(leg['tid'])};hangup_after_bridge=true{ids}")
            for u in devices:
                await self.esl.api(f"uuid_kill {u} LOSE_RACE")
            await self.esl.api(f"uuid_answer {app}")  # its CHANNEL_ANSWER connects the caller (agent_answered)
            return True

        async def expired():
            if leg.pop("app_only", False):
                self.agent_offers.pop(offer, None)
                await self.bridge_failed(leg, "no_answer")
        leg["alert"] = await self.alerts.start(leg["tid"], leg["extension"], "campaign" if campaign else "queue", ring,
                                               take, expired)
        if leg.get("cancelled"):  # while the alert was being sent
            await self.end_alert(leg)

    def app_may_answer(self, leg, fs_cause):
        """No device of the agent answered, but nobody declined and the app is still being alerted."""
        return bool(leg.get("alert") and not leg.get("app") and not leg.get("cancelled") and fs_cause not in phonealerts.DECLINED
                    and self.alerts.live(leg["alert"]))

    async def bridge_failed(self, leg, cause):
        if leg.get("failed"):
            return
        leg["failed"], leg["cause"] = True, cause
        await self.end_alert(leg)
        await self.publish(leg["tid"], "bridge_failed", {
            "call_id": leg["call_id"], "contact_id": leg["contact_id"], "queue_id": leg["queue_id"],
            "attempt": leg["attempt"], "extension": leg["extension"], "cause": cause}, leg["call_id"])

    async def on_emergency(self, e):
        """zc.<tid>.call.emergency: an extension dialled an emergency number (published at once, before
        the carrier answers; trunk_id is the first trunk tried, null if the tenant has none)."""
        tid, call_id = tenant_of(e), e.get("Unique-ID")
        if not tid or not call_id:
            return
        ext = e.get("variable_zc_caller_ext") or e.get("variable_sip_from_user") or e.get("Caller-Caller-ID-Number")
        try:
            await self.publish(tid, "emergency", {"call_id": call_id, "extension": ext,
                                                  "number": e.get("zc_number") or e.get("variable_zc_dial"),
                                                  "trunk_id": e.get("zc_trunk") or None}, call_id)
            log.warning("emergency call %s from %s to %s", call_id, ext, e.get("zc_number"))
            await self.mailer.emergency(tid, call_id, ext, e.get("zc_number") or e.get("variable_zc_dial"))
        except Exception as ex:  # noqa: BLE001
            log.error("emergency event failed: %s", ex)

    async def on_queue(self, e):
        tid, call_id = tenant_of(e), e.get("Unique-ID")
        if not tid or not call_id:
            return
        dom = self.domain(tid)
        req = {"call_id": call_id, "queue_number": e.get("variable_zc_queue"),
               "caller_number": e.get("Caller-Caller-ID-Number"), "caller_name": e.get("Caller-Caller-ID-Name")}
        # options from a transfer {type:"queue", enqueue:{required_skills, language, intent, priority}}
        req.update(self.enqueue_opts.pop(call_id, {}))
        if req.get("queue_name") or not req.get("queue_number"):  # the ACD takes exactly one queue key
            req.pop("queue_number", None)
        rep = await self.request_enqueue(tid, call_id, req)
        try:
            if rep and rep.get("ok"):
                await self.set_queue_vars(call_id, rep)
                await self.queue_media(tid, call_id, rep)
                log.info("queued %s in %s", call_id, req.get("queue_number") or req.get("queue_name") or req.get("queue_id"))
                return
            fallback = (rep or {}).get("fallback")
            if fallback:
                if not self.denials.reason(call_id):
                    await self.queue_rule(call_id, "policy")  # it never was in this queue
                res = await self.transfer(tid, call_id, fallback)
                log.info("enqueue refused, fallback %s -> %s", fallback.get("type"), res.get("code", "ok"))
            else:
                await self.esl.api(f"uuid_transfer {call_id} zc_queue_unavailable XML {dom}")
                log.info("no ACD for %s (%s): queue unavailable", call_id, "no reply" if rep is None else "refused")
        except Exception as ex:  # noqa: BLE001
            log.error("queue handling failed: %s", ex)

    async def request_enqueue(self, tid, call_id, req):
        """zc.<tid>.queue.cmd.enqueue (ADR 0005): the ACD's reply, or None (timeout, no ACD, bad JSON)."""
        envelope = {"specversion": "1.0", "id": uuid7(), "type": "zc.queue.cmd.enqueue", "source": SOURCE,
                    "time": now_iso(), "tenantid": tid, "correlationid": call_id, "subject": f"call/{call_id}",
                    "datacontenttype": "application/json", "dataschema": "zc.queue.cmd.enqueue/v1", "data": req}
        try:
            msg = await self.nc.request(f"zc.{tid}.queue.cmd.enqueue", json.dumps(envelope).encode(),
                                        timeout=ENQUEUE_TIMEOUT)
            return json.loads(msg.data)
        except Exception:  # noqa: BLE001  (timeout, no responders, bad JSON)
            return None

    async def set_queue_vars(self, call_id, rep):
        for key, var in (("contact_id", "zc_contact_id"), ("queue_id", "zc_queue_id")):
            if rep.get(key) and TOKEN_RE.match(str(rep[key])):
                await self.esl.api(f"uuid_setvar {call_id} {var} {rep[key]}")

    # --- IVR runtime support (ivr.py)
    async def execute(self, u, app, arg=""):
        """Run one dial-plan application on a parked call (sendmsg) and wait for it to finish:
        the CHANNEL_EXECUTE_COMPLETE event, or None if FreeSWITCH refused (the call is gone)."""
        eid = str(uuid.uuid4())
        fut = asyncio.get_running_loop().create_future()
        self.exec_wait[eid] = fut
        arg = str(arg).replace("\r", " ").replace("\n", " ")
        try:
            h, _ = await self.esl.command(f"sendmsg {u}\ncall-command: execute\nexecute-app-name: {app}\n"
                                          f"execute-app-arg: {arg}\nevent-uuid: {eid}")
            if not h.get("Reply-Text", "").startswith("+OK"):
                return None
            return await fut
        finally:
            self.exec_wait.pop(eid, None)

    async def render_tts(self, engine, voice, text, path):
        """Record what the TTS engine says into path (WAV): a null channel parked for it records its own
        output (RECORD_WRITE_ONLY) while `speak` runs. True when it finished."""
        leg = str(uuid.uuid4())
        out = await self.esl.api(f"originate {{origination_uuid={leg},RECORD_WRITE_ONLY=true,"
                                 f"zc_tts=true}}null/zc_tts &park()")
        if not out.startswith("+OK"):
            log.error("say render: cannot start a null channel (%s)", out[:80])
            return False
        try:
            if await self.execute(leg, "record_session", path) is None:
                return False
            done = await self.execute(leg, "speak", f"{engine}|{voice}|{text}")
            await self.execute(leg, "stop_record_session", path)
            return done is not None
        finally:
            await self.esl.api(f"uuid_kill {leg}")

    def is_user(self, dom, ext):
        try:
            return f'<user id="{ext}">' in (DIRECTORY / f"{dom}.xml").read_text()
        except OSError:
            return False

    def is_number(self, dom, ext):
        """A dial-plan number of the tenant that is not a phone (ring group, IVR number, queue...). Queue
        numbers are not listed one by one: the dial plan sends every 80xx that is not an IVR number to the
        ACD (render.py acd_queue)."""
        if QUEUE_RE.match(ext or ""):
            return True
        try:
            return f'expression="^{ext}$"' in (DIRECTORY.parent / "dialplan" / f"{dom}.xml").read_text()
        except OSError:
            return False

    def own_ips(self):
        return {SIP_IP, "127.0.0.1", "::1"} | {x for x in ENV("PUBLIC_IPS", "").split(",") if x}

    async def publish_event(self, tid, kind, data, correlation, stream):
        """CloudEvent zc.<tid>.<kind> (type zc.<kind>) into JetStream; plain NATS if no stream captures it."""
        eid = uuid7()
        env = {"specversion": "1.0", "id": eid, "type": f"zc.{kind}", "source": SOURCE, "time": now_iso(),
               "tenantid": tid, "correlationid": correlation, "subject": f"call/{correlation}",
               "datacontenttype": "application/json", "dataschema": f"zc.{kind}/v1", "data": data}
        body = json.dumps(env, separators=(",", ":")).encode()
        try:
            await self.js.publish(f"zc.{tid}.{kind}", body, stream=stream, headers={"Nats-Msg-Id": eid}, timeout=2)
        except Exception as ex:  # noqa: BLE001  (no stream yet: ivr-studio owns ZC_IVR)
            log.warning("%s not stored in %s (%s); published without JetStream", kind, stream, type(ex).__name__)
            await self.nc.publish(f"zc.{tid}.{kind}", body)

    # --- commands
    async def check_call(self, tid, call_id):
        if not isinstance(call_id, str) or not UUID_RE.match(call_id):
            return {"ok": False, "code": "invalid", "message": "call_id must be a UUID"}
        owner = await self.esl.api(f"uuid_getvar {call_id} zc_tenant_id")
        if owner == "_undef_":  # the customer's leg of a call that an agent placed: known only from a payment on it
            owner = await self.esl.api(f"uuid_getvar {call_id} zc_pci_tenant")
        if not owner or owner.startswith("-ERR") or owner == "_undef_":
            return {"ok": False, "code": "call_gone", "message": "no such call"}
        if owner != tid:
            return {"ok": False, "code": "tenant_mismatch", "message": "call belongs to another tenant"}
        return None

    async def call_parties(self, tid, call_id):
        """The extensions on this call now: the one that placed it and the one it is bridged to. Not everyone
        it ever rang or was transferred away from (call.extensions)."""
        call, found = self.calls.get(call_id), set()
        if call:
            if call.direction != "inbound" and not call.dial and call.extensions:
                found.add(call.extensions[0])
            if call.peer_ext:
                found.add(call.peer_ext)
                return found
        # Not seen from here (a restart during the call): FreeSWITCH knows the other leg.
        peer = await self.connected_to(call_id)
        if peer:
            found.add(await self.own_extension(peer, tid))
        if not call:
            found.add(await self.placed_by(call_id))
        found.discard(None)
        return found

    async def connected_to(self, leg, sure=False):
        """The leg that this one is connected to now, or None. Raises when that is not known. When a connection ends, FreeSWITCH
        clears signal_bond and leaves bridge_uuid as it was, so a leg that names somebody else by now does not count. sure: one of the two signal_bonds
        says so as well. FreeSWITCH sets them on both legs of a connection, a moment after its event."""
        async def names(u, var):  # "": that leg is over
            v = await self.esl.api(f"uuid_getvar {u} {var}")
            if v == "_undef_" or UUID_RE.fullmatch(v):
                return None if v == "_undef_" else v
            if (await self.esl.api(f"uuid_exists {u}")).strip() == "false":
                return ""
            raise RuntimeError(f"{var} is not known")
        silent = None
        for var in ("signal_bond", "bridge_uuid"):
            other = await names(leg, var)
            bond = other and await names(other, "signal_bond")
            back = other and (bond or await names(other, "bridge_uuid"))
            if back == leg and (bond or var == "signal_bond" or not sure):
                return other
            if other and back is None:
                silent = silent or other
        return None if sure else silent

    async def agent_on(self, call_id):
        """The agent's leg on this call for a stream that hears only the agent, or None when that is not certain."""
        for wait in (0.1, 0.2, 0.4, 0):
            try:
                other = await self.connected_to(call_id, sure=True)
            except Exception:  # noqa: BLE001
                return None
            if other or call_id not in self.bridged_to:
                return other
            await asyncio.sleep(wait)
        return None

    async def transfer(self, tid, call_id, target):
        err = await self.check_call(tid, call_id)
        if err:
            return err
        t, v, dom = (target or {}).get("type"), str((target or {}).get("value", "")), self.domain(tid)
        await self.stop_queue_media(call_id)  # leaves the ACD queue (a new queue sends its own media)
        if t != "ai_agent":  # the runtime (or anyone) moved the call on: the AI session is over, no fallback
            for sid in self.call_streams(call_id):
                if self.streams[sid].get("ai"):
                    self.streams[sid]["ai"]["handed_off"] = t
        if t == "hangup":
            out = await self.esl.api(f"uuid_kill {call_id} NORMAL_CLEARING")
        elif t == "extension" and EXT_RE.match(v):
            out = await self.esl.api(f"uuid_transfer {call_id} {v} XML {dom}")
        elif t == "voicemail" and EXT_RE.match(v):
            out = await self.esl.api(f"uuid_transfer {call_id} *99{v} XML {dom}")
        elif t == "queue" and (QUEUE_RE.match(v) or ((target or {}).get("enqueue") or {}).get("queue_name")
                               or QNAME_RE.match(v)):
            # by number (80xx) or by name (ADR 0010/0011 handoff: enqueue.queue_name or a name in value)
            opts = self.clean_enqueue_opts((target or {}).get("enqueue"))
            if opts is None:
                return {"ok": False, "code": "invalid", "message": "bad enqueue options"}
            if not QUEUE_RE.match(v) and not opts.get("queue_name"):
                opts["queue_name"] = v
            if opts:
                self.enqueue_opts[call_id] = opts
            out = await self.esl.api(f"uuid_transfer {call_id} {v if QUEUE_RE.match(v) and not opts.get('queue_name') else 'zc_queue_named'} XML {dom}")
        elif t == "play" and PROMPT_RE.match(v):
            # tenant prompt file, then hang up (zc_play in the tenant dial plan)
            await self.esl.api(f"uuid_setvar {call_id} zc_play_file {PROMPTS_DIR}/{dom}/{v}.wav")
            out = await self.esl.api(f"uuid_transfer {call_id} zc_play XML {dom}")
        elif t == "ai_agent" and TOKEN_RE.match(v):
            await self.cancel_agent_legs(call_id)
            return await self.ai_agent(tid, call_id, target)
        elif t == "ivr":
            # "<flow_id>" or "<flow_id>:<node_id>" (ADR 0005 on_timeout): run the flow again from that node
            flow_id, _, node = v.partition(":")
            if not ivr.UUID_RE.match(flow_id) or (node and not ivr.NODE_RE.match(node)):
                return {"ok": False, "code": "invalid", "message": "ivr value must be <flow_id>[:<node_id>]"}
            await self.esl.api(f"uuid_setvar {call_id} zc_ivr_flow {flow_id}")
            await self.esl.api(f"uuid_setvar {call_id} zc_ivr_node {node}".rstrip())  # no node: unset
            out = await self.esl.api(f"uuid_transfer {call_id} zc_ivr XML {dom}")
        else:
            return {"ok": False, "code": "invalid", "message": "unsupported target"}
        await self.cancel_agent_legs(call_id)
        if not out.startswith("+OK"):
            return {"ok": False, "code": "call_gone", "message": out[:120]}
        if call_id in self.calls:
            self.calls[call_id].peer_ext = None  # until the next bridge
        return {"ok": True}

    async def cancel_agent_legs(self, call_id, contact_id=None, attempt=None):
        """End the offers still open for this call (optionally only one of them). Returns how many agents."""
        # Also offers without a channel: CHANNEL_CREATE has not arrived yet, or only the app is alerted.
        legs = [leg for leg in self.open_offers() if leg["call_id"] == call_id
                and (contact_id is None or leg["contact_id"] == contact_id)
                and (attempt is None or attempt in (leg["attempt"], leg.get("round")))]
        await self.drop_offers(legs, "ORIGINATOR_CANCEL")
        return len(legs)

    async def cancel_bridge(self, tid, req):
        call_id = req.get("call_id")
        if not call_id or call_id in self.callbacks:
            return await self.cancel_callback(tid, req)
        err = await self.check_call(tid, call_id)
        if err:
            return err
        n = await self.cancel_agent_legs(call_id, req.get("contact_id"), as_int(req.get("attempt")) or None)
        return {"ok": True, "cancelled": n}

    async def bridge(self, tid, req):
        call_id, contact_id, attempt = req.get("call_id"), req.get("contact_id"), as_int(req.get("attempt")) or 1
        key = (tid, call_id, contact_id, attempt)
        if key in self.bridges:
            return await asyncio.shield(self.bridges[key])  # retried command (even mid-flight): same answer, no second ring
        fut = asyncio.get_running_loop().create_future()
        self.bridges[key] = fut
        try:
            reply = await self._bridge(tid, req, call_id, contact_id, attempt)
        except Exception:
            self.bridges.pop(key, None)
            fut.cancel()
            raise
        if reply.get("code") in ("tenant_mismatch", "invalid", "call_gone") and not reply.get("ok"):
            self.bridges.pop(key, None)  # nothing was started: a corrected retry may run
        fut.set_result(reply)
        return reply

    async def _bridge(self, tid, req, call_id, contact_id, attempt):
        err = await self.check_call(tid, call_id)
        if err:
            return err
        if req.get("targets") is not None:
            return await self._bridge_group(tid, req, call_id, contact_id, attempt)
        target = req.get("target") or {}
        ext = str(target.get("value", ""))
        if target.get("type") != "extension" or not EXT_RE.match(ext):
            return {"ok": False, "code": "invalid", "message": "target must be an extension"}
        for v in (contact_id, req.get("queue_id")):
            if v is not None and not TOKEN_RE.match(str(v)):
                return {"ok": False, "code": "invalid", "message": "bad contact_id/queue_id"}
        await self.cancel_agent_legs(call_id)  # a new offer replaces any agent leg still ringing
        ring = max(5, min(as_int(req.get("ring_timeout_seconds")) or 20, 120))
        dom = self.domain(tid)
        agent = str(uuid.uuid4())
        leg = {"call_id": call_id, "contact_id": contact_id, "queue_id": req.get("queue_id"), "extension": ext,
               "attempt": attempt, "tid": tid, "t0": time.monotonic(),
               "ringing": asyncio.get_running_loop().create_future()}
        if await self.busy(ext, dom):  # on a direct or outgoing call: do not ring a second one at the agent
            await self.bridge_failed(leg, "busy")
            return {"ok": False, "code": "busy", "message": "the agent is on another call"}
        for k, var in (("contact_id", "zc_contact_id"), ("queue_id", "zc_queue_id")):
            if req.get(k):
                await self.esl.api(f"uuid_setvar {call_id} {var} {req[k]}")
        cid = await self.esl.api(f"uuid_getvar {call_id} caller_id_number")
        cname = caller_name(req.get("caller_id_name"), 48)
        vars_ = (f"zc_agent_offer={agent},process_cdr=false,originate_timeout={ring},"
                 f"ignore_early_media=true,hangup_after_bridge=true,"
                 f"zc_tenant_id={tid},"
                 f"zc_contact_id={contact_id or ''},zc_queue_id={req.get('queue_id') or ''},"
                 f"origination_caller_id_number={cid if NUMBER_RE.match(cid or '') else 'queue'}"
                 + (f",origination_caller_id_name='{cname}'" if cname else "")
                 # auto_answer: headers phones understand as "answer at once" (others just ring as usual)
                 + (f",sip_h_Call-Info=<sip:{SIP_IP}>;answer-after=0,sip_h_Alert-Info=<http://127.0.0.1>;info=alert-autoanswer"
                    if req.get("auto_answer") is True else ""))
        job = await self.start_agent_offer(agent, leg, ring, f"originate {{{vars_}}}user/{ext}@{dom} &park()")
        done, _ = await asyncio.wait({leg["ringing"], job}, timeout=5, return_when=asyncio.FIRST_COMPLETED)
        if leg["ringing"].done() and leg["ringing"].result():
            reply = {"ok": True}
        elif job in done and not job.result().startswith("+OK"):
            fs = job.result().replace("-ERR", "").strip()
            if leg.get("app") or leg.get("app_only") or self.app_may_answer(leg, fs):
                return {"ok": True}
            code = CAUSES.get(fs, "rejected")
            if not leg.get("cancelled"):
                await self.bridge_failed(leg, code)
            reply = {"ok": False, "code": code, "message": "agent leg failed"}
        elif leg.get("failed"):
            reply = {"ok": False, "code": leg.get("cause", "rejected"), "message": "agent leg failed"}
        else:
            reply = {"ok": True}
        return reply

    async def _bridge_group(self, tid, req, call_id, contact_id, attempt):
        """ring_all: ring every target at once; the first to answer is bridged (on_agent_leg)."""
        targets = req.get("targets")
        if not isinstance(targets, list) or not 0 < len(targets) <= RING_ALL_MAX:
            return {"ok": False, "code": "invalid", "message": f"targets must list 1-{RING_ALL_MAX} extensions"}
        legs, seen = [], set()
        for t in targets:
            ext = str(t.get("value", "")) if isinstance(t, dict) else ""
            if not isinstance(t, dict) or t.get("type") != "extension" or not EXT_RE.match(ext) or ext in seen:
                return {"ok": False, "code": "invalid", "message": "each target must be a different extension"}
            seen.add(ext)
            legs.append((ext, as_int(t.get("attempt")) or attempt))
        for v in (contact_id, req.get("queue_id")):
            if v is not None and not TOKEN_RE.match(str(v)):
                return {"ok": False, "code": "invalid", "message": "bad contact_id/queue_id"}
        await self.cancel_agent_legs(call_id)  # a new offer replaces any agent leg still ringing
        ring = max(5, min(as_int(req.get("ring_timeout_seconds")) or 20, 120))
        dom = self.domain(tid)
        for k, var in (("contact_id", "zc_contact_id"), ("queue_id", "zc_queue_id")):
            if req.get(k):
                await self.esl.api(f"uuid_setvar {call_id} {var} {req[k]}")
        cid = await self.esl.api(f"uuid_getvar {call_id} caller_id_number")
        cname = caller_name(req.get("caller_id_name"), 48)
        group = {"won": False}
        on_call = await self.busy_of([ext for ext, _ in legs], dom)
        started = []
        for ext, leg_attempt in legs:
            agent = str(uuid.uuid4())
            leg = {"call_id": call_id, "contact_id": contact_id, "queue_id": req.get("queue_id"), "extension": ext,
                   "attempt": leg_attempt, "round": attempt, "group": group, "tid": tid, "t0": time.monotonic(),
                   "ringing": asyncio.get_running_loop().create_future()}
            if ext in on_call:
                await self.bridge_failed(leg, "busy")
                continue
            vars_ = (f"zc_agent_offer={agent},process_cdr=false,originate_timeout={ring},"
                     f"ignore_early_media=true,hangup_after_bridge=true,"
                     f"zc_tenant_id={tid},"
                     f"zc_contact_id={contact_id or ''},zc_queue_id={req.get('queue_id') or ''},"
                     f"origination_caller_id_number={cid if NUMBER_RE.match(cid or '') else 'queue'}"
                     + (f",origination_caller_id_name='{cname}'" if cname else "")
                     + (f",sip_h_Call-Info=<sip:{SIP_IP}>;answer-after=0,sip_h_Alert-Info=<http://127.0.0.1>;info=alert-autoanswer"
                        if req.get("auto_answer") is True else ""))
            job = await self.start_agent_offer(agent, leg, ring, f"originate {{{vars_}}}user/{ext}@{dom} &park()")
            started.append((agent, leg, job))
        return {"ok": True, "legs": len(started)}

    async def start_agent_offer(self, offer, leg, ring, command):
        """One job for all contacts, and an alert to the agent's phone app. Passing origination_uuid to user/ would
        reuse it on every device.

        process_cdr=false in the command: the caller's leg is the call. A phone that did not get it has no other leg, so
        FreeSWITCH would try to write a cdrs row for it too. PostgreSQL refuses that row (no tenant_id) and the module
        then drops its database connection and keeps the row in a file; with a tenant_id it would be a second call."""
        leg["offer"] = offer
        self.agent_offers[offer] = leg
        try:
            await self.alert_agent(offer, leg, ring)
            if leg.get("cancelled") or leg.get("app"):  # over before the phones rang
                self.agent_offers.pop(offer, None)
                job = asyncio.get_running_loop().create_future()
                job.set_result("-ERR ORIGINATOR_CANCEL")
                return job
            job = await self.esl.bgapi(command)
        except BaseException:
            self.agent_offers.pop(offer, None)
            await self.end_alert(leg)
            raise
        asyncio.create_task(self.finish_agent_offer(offer, leg, job))
        return job

    async def finish_agent_offer(self, offer, leg, job):
        """The originate job is over: one device won, or none of them answered."""
        try:
            res = await asyncio.wait_for(asyncio.shield(job), timeout=130)
        except Exception:  # an event socket failure must not leave an offer reserved
            res = "-ERR NORMAL_TEMPORARY_FAILURE"
        # The job completes after FreeSWITCH chooses the answering device. A stale
        # contact can hang up first, and several CHANNEL_ANSWER events may race.
        winner = res[4:].strip() if isinstance(res, str) and res.startswith("+OK ") else ""
        cause = str(res).removeprefix("-ERR").strip()
        if not winner and not (leg.get("group") or {}).get("won") and self.app_may_answer(leg, cause):
            leg["app_only"] = True  # stays in agent_offers: take, expired and cancel find it there
            if not leg["ringing"].done():
                leg["ringing"].set_result(True)
            return
        self.agent_offers.pop(offer, None)
        if leg.get("app"):  # the app answered first, which is what ended the job
            if UUID_RE.fullmatch(winner):
                await self.esl.api(f"uuid_kill {winner} LOSE_RACE")
            return
        if UUID_RE.fullmatch(winner):
            leg["winner"] = winner
            self.agent_legs[winner] = leg
            await self.on_agent_leg({"Unique-ID": winner}, "CHANNEL_ANSWER")
            return
        if not leg["ringing"].done():
            leg["ringing"].set_result(False)
        if not leg.get("cancelled") and not (leg.get("group") or {}).get("won"):
            await self.bridge_failed(leg, CAUSES.get(cause, "rejected"))

    # --- queue media (ADR 0005 section 12)
    def queue_prompt(self, tid, name, languages):
        """(FreeSWITCH path, seconds) of a queue recording in the first language that has it, or None."""
        if not PROMPT_RE.match(str(name or "")) or not UUID_RE.match(tid or ""):
            return None
        for lang in languages:
            for local, fs in QUEUE_PROMPT_DIRS:
                p = local / tid / lang / f"{name}.wav"
                if p.exists():
                    return f"{fs}/{tid}/{lang}/{name}.wav", wav_seconds(p)
        log.warning("queue recording %s missing for tenant %s (%s)", name, tid, ",".join(languages))
        return None

    async def queue_media(self, tid, call_id, rep):
        """Apply a queue's media (enqueue reply or call.cmd.queue_media): recording rule now, prompts from a task."""
        m = (rep or {}).get("media")
        if m is None and (rep or {}).get("ok"):
            m = {}  # an ACD without queue media: no rule against recording
        if not isinstance(m, dict) or not UUID_RE.match(str(call_id or "")):
            return {"ok": False, "code": "invalid", "message": "media must be an object"}
        rec = m.get("recording") if m.get("recording") in ("policy", "off", "opt_out") else "policy"
        digit = str(m.get("opt_out_digit") or "")
        langs = [x for x in (m.get("languages") or []) if isinstance(x, str) and LANG_RE.match(x)][:4] or ["en"]
        await self.stop_queue_media(call_id, left=False)
        if rec == "off":
            await self.denials.deny(call_id, denials.QUEUE)
        else:
            await self.queue_rule(call_id, rec + "_waiting")
        qm = {"tid": tid, "recording": rec, "digit": digit if rec == "opt_out" and re.match(r"^[0-9]$", digit) else "",
              "playing": None, "task": None, "langs": langs}
        cb = str(m.get("callback_digit") or "")
        if re.match(r"^[0-9]$", cb) and cb != qm["digit"]:
            qm["cb_digit"] = cb
            qm["cb_prompt"] = m.get("callback_prompt") if PROMPT_RE.match(str(m.get("callback_prompt") or "")) else None
        self.qmedia[call_id] = qm
        intro = m.get("intro_prompt")
        more = m.get("comfort_prompts") if isinstance(m.get("comfort_prompts"), list) else []
        comfort = [p for p in [m.get("comfort_prompt"), *more[:14]] if p]
        every = max(0, min(as_int(m.get("comfort_interval_seconds")), 3600))
        ann = m.get("announce") if isinstance(m.get("announce"), dict) else None
        if intro or comfort or ann:
            qm["task"] = asyncio.create_task(self._queue_prompts(call_id, qm, intro, comfort, every, langs, ann))
        return {"ok": True}

    async def _queue_prompts(self, call_id, qm, intro, comfort, every, langs, ann=None):
        """Everything a waiting caller hears over the hold music, one thing at a time: the intro, then the place in
        line and expected wait (ann), and the comfort recordings in turn. Intervals count from the end of the last."""
        now = time.monotonic
        try:
            await asyncio.sleep(QUEUE_MEDIA_DELAY)
            if intro:
                await self._play_queue_prompt(call_id, qm, self.queue_prompt(qm["tid"], intro, langs))
            ann_every = max(0, min(as_int((ann or {}).get("interval_seconds")), 3600))
            next_ann = now() if ann else None
            next_comfort, played = now() + every if comfort else None, 0
            while next_ann is not None or next_comfort is not None:
                due = min(t for t in (next_ann, next_comfort) if t is not None)
                await asyncio.sleep(max(0.0, due - now()))
                if self.qmedia.get(call_id) is not qm:
                    return
                if next_ann is not None and next_ann <= due:
                    done = await self._announce(call_id, qm, ann, langs)
                    if done == "later":
                        next_ann = now() + (min(ann_every, ANNOUNCE_RETRY_S) if ann_every else ANNOUNCE_RETRY_S)
                    else:
                        next_ann = now() + ann_every if ann_every and done != "stop" else None
                    continue
                await self._play_queue_prompt(call_id, qm, self.queue_prompt(qm["tid"], comfort[played % len(comfort)], langs))
                played += 1
                if every:
                    next_comfort = now() + every
                else:  # interval 0: each recording plays once
                    next_comfort = now() if played < len(comfort) else None
        except asyncio.CancelledError:
            pass
        except Exception as ex:  # noqa: BLE001
            log.error("queue prompts for %s failed: %s", call_id, ex)

    async def _announce(self, call_id, qm, ann, langs):
        """One announcement with the built-in phrases. "later" while an agent's phone rings for this caller or the ACD
        does not answer, "stop" when the caller is no longer waiting."""
        place = {}
        if ann.get("position") is True or ann.get("wait") is True:
            place = await self.queue_request(qm["tid"], "position", {"call_id": call_id}, call_id)
            if place is None or place.get("status") == "offered":
                return "later"
            if not place.get("ok"):
                return "stop"
        if self.qmedia.get(call_id) is not qm:
            return "stop"
        said = queueannounce.phrases(ann, place, qm.get("said_position"))
        if isinstance(place.get("position"), int) and place["position"] > 0:
            qm["said_position"] = min(place["position"], qm.get("said_position") or place["position"])
        paths, secs = [], 0.0
        local, fs = SOUNDS_DIR
        for lang in queueannounce.languages(langs, ann.get("languages") == "both"):
            for name in said:
                f = local / lang / "queue" / f"{name}.wav"
                if f.exists():
                    paths.append(f"{fs}/{lang}/queue/{name}.wav")
                    secs += wav_seconds(f)
                else:
                    log.warning("queue phrase %s/%s is missing", lang, name)
        if paths:
            await self._play_queue_prompt(call_id, qm, (paths[0] if len(paths) == 1 else "file_string://" + "!".join(paths), secs))
        return "done"

    async def _play_queue_prompt(self, call_id, qm, prompt):
        """Play one recording to the waiting caller in place of the hold music, and wait until it ends."""
        if not prompt:
            return
        path, secs = prompt
        # Play to the waiting leg only. Native playback resumes the underlying
        # hold track. A displacement media bug crashed the staging build at teardown.
        out = await self.esl.api(f"uuid_broadcast {call_id} playback::{path} aleg")
        if not out.startswith("+OK"):
            return
        qm["playing"] = path
        try:
            await asyncio.sleep(secs)
        finally:
            if qm.get("playing") == path:
                qm["playing"] = None

    async def queue_rule(self, call_id, value):
        """Store the rule of a queue that records. When that is not confirmed, the rule of the queue before stays."""
        try:
            if (await self.esl.api(f"uuid_setvar {call_id} zc_queue_recording {value}")).startswith("+OK"):
                self.denials.allow_queue(call_id)
                return
        except Exception:  # noqa: BLE001
            pass
        log.warning("the recording rule %s could not be stored on %s", value, call_id)

    async def may_record(self, call_id, qm):
        """The caller leaves a queue: from here on the call can be recorded, unless its queue or the caller said no."""
        rule = qm and qm["recording"]
        if not qm:  # it waited while this service started again: whether the opt-out key was pressed is not known then
            try:
                waiting = await self.esl.api(f"uuid_getvar {call_id} zc_queue_recording")
            except Exception:  # noqa: BLE001
                return
            rule = "policy" if waiting == "policy_waiting" and not self.denials.reason(call_id) else None
        if rule in ("policy", "opt_out") and self.denials.reason(call_id) != "caller_opted_out":
            await self.queue_rule(call_id, rule)

    async def stop_queue_media(self, call_id, left=True):
        """The caller left the queue (agent answered, transfer): stop prompts; the recording rule stays."""
        qm = self.qmedia.pop(call_id, None)
        if left:
            await self.may_record(call_id, qm)
        if not qm:
            return
        if qm.get("task"):
            qm["task"].cancel()
        if qm.get("playing"):
            await self.esl.api(f"uuid_break {call_id}")

    def drop_queue_media(self, call_id):
        qm = self.qmedia.pop(call_id, None)
        if qm and qm.get("task"):
            qm["task"].cancel()

    async def on_queue_dtmf(self, call_id, digit):
        qm = self.qmedia.get(call_id)
        if qm and qm.get("cb_digit") and digit == qm["cb_digit"]:
            await self.on_callback_key(call_id, qm)
            return
        if not qm or not qm["digit"] or digit != qm["digit"] or qm.get("opted_out"):
            return
        qm["opted_out"] = True
        await self.denials.deny(call_id, denials.OPT_OUT)
        log.info("caller on %s opted out of recording", call_id)  # no caller input in logs, only the outcome

    async def cmd_queue_media(self, tid, req):
        call_id = req.get("call_id")
        err = await self.check_call(tid, call_id)
        if err:
            return err
        return await self.queue_media(tid, call_id, req)

    # --- queue callbacks (ADR 0005 section 13) ----------------------------------------------------------------------
    async def queue_request(self, tid, action, data, correlation):
        """zc.<tid>.queue.cmd.<action> at the ACD: its reply, or None (timeout, no ACD, bad JSON)."""
        envelope = {"specversion": "1.0", "id": uuid7(), "type": f"zc.queue.cmd.{action}", "source": SOURCE,
                    "time": now_iso(), "tenantid": tid, "correlationid": correlation, "subject": f"call/{correlation}",
                    "datacontenttype": "application/json", "dataschema": f"zc.queue.cmd.{action}/v1", "data": data}
        try:
            msg = await self.nc.request(f"zc.{tid}.queue.cmd.{action}", json.dumps(envelope).encode(),
                                        timeout=ENQUEUE_TIMEOUT)
            return json.loads(msg.data)
        except Exception:  # noqa: BLE001  (timeout, no responders, bad JSON)
            return None

    async def on_callback_key(self, call_id, qm):
        """The waiting caller pressed the queue's callback key: keep the place in line, confirm, hang up."""
        if qm.get("cb_requested"):
            return
        qm["cb_requested"] = True
        rep = await self.queue_request(qm["tid"], "callback", {"call_id": call_id}, call_id)
        if not rep or not rep.get("ok"):
            qm["cb_requested"] = False
            log.info("callback for %s refused: %s", call_id, (rep or {}).get("code", "no reply"))
            return
        prompt = self.queue_prompt(qm["tid"], rep.get("prompt") or qm.get("cb_prompt"), qm.get("langs") or ["en"])
        await self.stop_queue_media(call_id)
        await self.esl.api(f"uuid_setvar {call_id} zc_callback_requested true")
        if prompt:
            await self._play_queue_prompt(call_id, {"playing": None}, prompt)
        else:
            await asyncio.sleep(0.5)
        await self.esl.api(f"uuid_kill {call_id} NORMAL_CLEARING")
        log.info("caller on %s chose a callback (contact %s)", call_id, rep.get("contact_id"))

    async def callback(self, tid, req):
        """call.cmd.callback: ring the agent; when the agent answers, the dial plan dials the caller's number."""
        contact_id, attempt = str(req.get("contact_id") or ""), as_int(req.get("attempt"))
        target = req.get("target") if isinstance(req.get("target"), dict) else {}
        ext, number = str(target.get("value") or ""), str(req.get("number") or "")
        dom = self.domain(tid)
        if not dom:
            return {"ok": False, "code": "invalid", "message": "unknown tenant"}
        if not UUID_RE.match(contact_id) or attempt < 1 or target.get("type") != "extension" or not EXT_RE.match(ext):
            return {"ok": False, "code": "invalid", "message": "contact_id, attempt and target extension are required"}
        for leg, cb in self.callbacks.items():
            if cb["contact_id"] == contact_id and cb["attempt"] == attempt:
                return self.ring_reply(leg)  # retried command: already ringing
        if not NUMBER_RE.match(number):
            return {"ok": False, "code": "invalid", "message": "number must be digits"}
        if not re.fullmatch(r"[0-9]{2,8}", number) and not self.outbound_trunk(tid, number):
            return {"ok": False, "code": "no_route", "message": "no outbound trunk for this number"}
        if await self.esl.api(f"user_exists id {ext} {dom}") != "true":
            return {"ok": False, "code": "unknown_extension", "message": "no such extension"}
        ring = max(5, min(as_int(req.get("ring_timeout_seconds")) or 20, 120))
        name = caller_name(req.get("caller_id_name"), 60) or "Callback"
        queue_id = str(req.get("queue_id") or "")
        x = str(uuid.uuid4())
        cb = self.callbacks[x] = {"tid": tid, "contact_id": contact_id, "attempt": attempt,
                                  "queue_id": queue_id if UUID_RE.match(queue_id) else "", "answered": False,
                                  "bridged": False, "done": False}
        vars_ = (f"originate_timeout={ring},ignore_early_media=true,zc_tenant_id={tid},"
                 f"zen_tenant_id={tid},zc_originate=true,zc_from_extension={ext},zc_callback_contact={contact_id},"
                 f"zc_callback_attempt={attempt},origination_caller_id_number={number},"
                 f"origination_caller_id_name='{name}'")

        def taken(app):
            if self.callbacks.pop(x, None):
                cb["answered"] = True
                self.callbacks[app] = cb
                asyncio.create_task(self.callback_result(app, "agent_answered"))

        async def unanswered(_):
            await self.callback_result(x, "agent_no_answer", "no_answer")
            self.callbacks.pop(x, None)
        await self.alert_first(x, tid, ext, "callback", ring, f"{number} XML {dom}",
                               {"zc_originate": "true", "zc_from_extension": ext, "zc_callback_contact": contact_id,
                                "zc_callback_attempt": attempt}, number, on_take=taken, on_expire=unanswered)
        try:
            job = await self.ring_phones(x, tid, ext, dom, ring, vars_, f"{number} XML {dom}", lambda: cb["done"])
        except BaseException:
            await self.drop_first(x)
            self.callbacks.pop(x, None)
            raise
        if job is None:  # withdrawn before a phone rang
            if x in self.replaced:
                return self.ring_reply(x)
            self.callbacks.pop(x, None)
            return {"ok": False, "code": "call_gone", "message": "the callback was withdrawn"}
        asyncio.create_task(self._callback_job(x, job))
        return self.ring_reply(x)

    async def callback_result(self, leg, outcome, cause=""):
        cb = self.callbacks.get(leg)
        if not cb or cb["done"]:
            return
        if outcome != "agent_answered":
            cb["done"] = True
        data = {"call_id": leg, "contact_id": cb["contact_id"], "queue_id": cb["queue_id"] or None,
                "attempt": cb["attempt"], "outcome": outcome, "cause": cause or None}
        await self.publish_event(cb["tid"], "call.callback_result", data, cb["contact_id"], STREAM)
        log.info("callback %s attempt %d: %s %s", cb["contact_id"], cb["attempt"], outcome, cause or "")

    async def _callback_job(self, x, job):
        """The originate job ends when the agent answers (+OK) or does not (-ERR <cause>)."""
        leg, res = await self.ring_result(x, job)
        if not await self.first_over(x, leg, res):
            return
        if leg and leg != x and x in self.callbacks:  # one of several phones answered: it is the call from here on
            self.callbacks[leg] = self.callbacks.pop(x)
        try:
            await self._callback_ring_over(leg or x, res)
        finally:
            await self.release_ring(x, leg)

    async def _callback_ring_over(self, leg, res):
        cb = self.callbacks.get(leg)
        if not cb:
            return
        if cb["done"]:  # withdrawn while ringing
            if not res.startswith("+OK"):
                self.callbacks.pop(leg, None)
            return
        if res.startswith("+OK"):
            cb["answered"] = True
            await self.callback_result(leg, "agent_answered")
            return
        fs = res.replace("-ERR", "").strip().split(" ")[0]
        code = CAUSES.get(fs, "rejected" if fs else "failed")
        if code == "call_gone":
            code = "no_answer"  # ORIGINATOR_CANCEL here means the ring was withdrawn
        await self.callback_result(leg, "agent_no_answer", code)
        self.callbacks.pop(leg, None)

    async def on_callback_bridged(self, leg):
        cb = self.callbacks.get(leg)
        if cb and not cb["bridged"]:
            cb["bridged"] = True
            await self.callback_result(leg, "customer_answered")

    async def on_callback_hangup(self, e):
        """The agent's leg ended. Before the caller answered, say why; after, call.ended closes the contact."""
        leg = e.get("Unique-ID")
        cb = self.callbacks.get(leg)
        if not cb:
            return
        if cb["answered"] and not cb["bridged"] and not cb["done"]:
            fs = (e.get("variable_last_bridge_hangup_cause") or e.get("variable_originate_disposition")
                  or e.get("Hangup-Cause") or "")
            if fs == "USER_BUSY":
                await self.callback_result(leg, "customer_busy", "busy")
            elif fs in ("NO_ROUTE_DESTINATION", "UNALLOCATED_NUMBER", "INVALID_NUMBER_FORMAT", "INCOMPATIBLE_DESTINATION"):
                await self.callback_result(leg, "failed", "no_route")
            else:
                await self.callback_result(leg, "customer_no_answer", CAUSES.get(fs, "no_answer"))
        if cb["answered"] or cb["done"]:
            self.callbacks.pop(leg, None)

    async def cancel_callback(self, tid, req):
        """cancel_bridge for a callback (no caller call): stop the ring or the call by contact and attempt."""
        contact_id, attempt = req.get("contact_id"), as_int(req.get("attempt")) or None
        n = 0
        for leg, cb in list(self.callbacks.items()):
            if cb["tid"] != tid or cb["contact_id"] != contact_id or (attempt and cb["attempt"] != attempt):
                continue
            if req.get("call_id") and req["call_id"] != leg:
                continue
            cb["done"] = True  # withdrawn by the ACD: no result to report
            first = await self.drop_first(leg)
            if first and first["gone"]:  # only the app was still being alerted
                self.callbacks.pop(leg, None)
                await self.release_ring(leg, None, report=False)
            elif leg in self.rings:
                await self.stop_ring(leg)
            else:
                await self.esl.api(f"uuid_kill {leg} ORIGINATOR_CANCEL")
            n += 1
        return {"ok": True, "cancelled": n}

    # --- agent-first calls (callback, originate) and the agent's phone app
    async def alert_first(self, x, tid, ext, source, ring, dest, vars_, dialed, origin=None, on_take=None, on_expire=None):
        """Alert the app of the extension that agent-first leg x rings. When the app answers, its own leg takes over
        from x and goes on to dest; x then leaves no events. on_take(app leg), on_expire(x already reported its end)."""
        async def take(app):
            first = self.app_first.pop(x, None)
            if first is None:
                return False  # another phone answered, or the call was withdrawn
            self.replaced[x] = app
            while len(self.replaced) > phonealerts.KEEP:
                self.replaced.pop(next(iter(self.replaced)))
            self.calls.pop(x, None)
            call = Call(tid, "outbound", origin)
            call.add_ext(ext)
            call.dialed = dialed
            self.calls[app] = call
            if on_take:
                on_take(app)
            await self.esl.api(f"uuid_setvar_multi {app} " + ";".join(f"{k}={v}" for k, v in vars_.items() if v))
            if first["gone"]:
                await self.release_ring(x, None, report=False)
            elif x in self.rings:
                await self.stop_ring(x, taken=True)  # first_over releases it when the originate job ends
            else:
                await self.esl.api(f"uuid_setvar {x} process_cdr false")
                await self.esl.api(f"uuid_kill {x} LOSE_RACE")
            await self.esl.api(f"uuid_answer {app}")
            await self.esl.api(f"uuid_transfer {app} {dest}")
            return True

        async def expired():
            first = self.app_first.pop(x, None)
            if first is None:
                return
            reported = bool(first["held"])
            if reported:
                await self.on_event(first["held"])
            if first["gone"]:
                if x in self.rings:  # several phones rang and all failed: one failed call
                    reported = bool(self.rings[x]["legs"])
                    await self.release_ring(x, None)
                if on_expire:
                    await on_expire(reported)
        self.app_first[x] = first = {"attempt": None, "held": None, "gone": False}
        first["attempt"] = await self.alerts.start(tid, ext, source, ring, take, expired)
        if not first["attempt"]:
            self.app_first.pop(x, None)
        elif self.app_first.get(x) is not first:  # withdrawn while the alert was being sent
            await self.alerts.stop(first["attempt"])

    def app_first_event(self, e, name, u):
        """Events of an agent-first leg while the app is alerted too. True = held back: the call is reported from the
        moment a phone answers, and a phone that is off does not end it while the app may still answer."""
        first = self.app_first[u]
        if name in ("CHANNEL_CREATE", "CHANNEL_EXECUTE"):
            return True
        if name == "CHANNEL_HANGUP_COMPLETE" and self.first_may_wait(u, e.get("Hangup-Cause", "")):
            first["held"] = e
            fut = self.orig_wait.pop(u, None)
            if fut and not fut.done():
                fut.set_result(True)
            return True
        if name in ("CHANNEL_ANSWER", "CHANNEL_HANGUP_COMPLETE"):
            self.app_first.pop(u, None)
            asyncio.create_task(self.alerts.stop(first["attempt"]))
        return False

    async def drop_first(self, x):
        first = self.app_first.pop(x, None)
        if first:
            await self.alerts.stop(first["attempt"])
        return first

    async def first_over(self, x, leg, res):
        """The originate job of agent-first call x ended (ring_result). False: this does not end the call, because
        the app has taken it or may still answer; release_ring then runs when that is decided."""
        if x in self.replaced:
            if leg:  # the only phone answered at the same moment
                await self.esl.api(f"uuid_setvar {leg} process_cdr false")
                await self.esl.api(f"uuid_kill {leg} LOSE_RACE")
            await self.release_ring(x, None, report=False)
            return False
        if not leg and self.first_may_wait(x, res.replace("-ERR", "").strip().split(" ")[0]):
            return False
        await self.drop_first(x)
        return True

    def first_may_wait(self, x, fs_cause):
        first = self.app_first.get(x)
        if first and fs_cause not in phonealerts.DECLINED and self.alerts.live(first["attempt"]):
            first["gone"] = True
            return True
        return False

    # --- agent-first calls (callback, originate): ring every registered phone of one extension
    async def ring_phones(self, x, tid, ext, dom, seconds, vars_, destination, withdrawn=lambda: False):
        """Ring the extension for agent-first call x and return the originate job (None: withdrawn meanwhile).

        With one registered phone, x is its channel. user/ would give the same origination_uuid to every phone of an
        extension, and FreeSWITCH then rings only the first, which may be a browser that is gone. With several
        phones each channel gets its own uuid, and its events wait in self.rings until the job names the phone that
        answered. That channel is then the call: the only one that is reported and written to cdrs."""
        phones = (await self.esl.api(f"sofia_contact */{ext}@{dom}")).count("sofia/")
        if withdrawn() or x in self.replaced:
            return None
        several = phones > 1
        if not several and x not in self.app_first:
            return await self.esl.bgapi(f"originate {{origination_uuid={x},{vars_}}}user/{ext}@{dom} {destination}")
        if several:
            self.rings[x] = {"tid": tid, "seconds": seconds, "legs": {}, "now": None, "cancelled": False,
                             "taken": False, "over": False}
        try:
            # Only the phone that wins runs the destination, so only its call record is switched on, also without us.
            # Not with execute_on_answer: phones that answer at the same moment all run it, and originate then sets
            # its variables on the winner again (process_cdr=false).
            app = destination[1:].replace("(", ":", 1).rstrip(")") if destination.startswith("&") else f"transfer:{destination}"
            # The same for one phone while the app is alerted too: if the phone fails, the app may still take the call.
            return await self.esl.bgapi(f"originate {{{'zc_ring' if several else 'origination_uuid'}={x},"
                                        f"process_cdr=false,{vars_}}}user/{ext}@{dom} "
                                        f"'set:process_cdr=true,{app}' inline")
        except BaseException:
            self.rings.pop(x, None)
            raise

    def ring_reply(self, x):
        """The call id is known at once only when one phone rings; otherwise the call's events carry it."""
        return {"ok": True} if x in self.rings else {"ok": True, "call_id": self.replaced.get(x, x)}

    def ring_event(self, e, name, u):
        """True: e belongs to one of several phones ringing for one call and is kept, or dropped if another answered."""
        if not u or not (name or "").startswith("CHANNEL_"):
            return False
        x, ring = next(((k, r) for k, r in self.rings.items() if u in r["legs"]), (None, None))
        if ring is None:
            x = e.get("variable_zc_ring") or ""
            ring = self.rings.get(x)
            if (ring is None or ring["over"] or not UUID_RE.fullmatch(u)
                    or e.get("variable_zc_tenant_id") != ring["tid"]):
                return False
            ring["legs"][u] = []
            if ring["cancelled"]:
                asyncio.create_task(self.stop_phone(ring, u))
        if ring["now"] is e:
            return False  # handed back by release_ring
        if ring["over"]:
            if name == "CHANNEL_HANGUP_COMPLETE":
                ring["legs"].pop(u)
                if not ring["legs"]:
                    self.rings.pop(x, None)
            return True
        ring["legs"][u].append(e)
        if name == "CHANNEL_ANSWER" and x in self.app_first:  # the app is too late
            asyncio.create_task(self.alerts.stop(self.app_first.pop(x)["attempt"]))
        if name in ("CHANNEL_PROGRESS", "CHANNEL_PROGRESS_MEDIA", "CHANNEL_ANSWER"):
            fut = self.orig_wait.pop(x, None)
            if fut and not fut.done():
                fut.set_result(True)
        return True

    async def stop_ring(self, x, taken=False):
        """Stop all phones ringing for x, also one whose channel does not exist yet. taken: the app has the call."""
        ring = self.rings.get(x)
        if ring and not ring["over"]:
            ring["cancelled"], ring["taken"] = True, taken
            for u in list(ring["legs"]):
                await self.stop_phone(ring, u)

    async def stop_phone(self, ring, u):
        if ring["taken"]:  # the call record is the app's
            await self.esl.api(f"uuid_setvar {u} process_cdr false")
        await self.esl.api(f"uuid_kill {u} {'LOSE_RACE' if ring['taken'] else 'ORIGINATOR_CANCEL'}")

    async def ring_result(self, x, job):
        """(channel that answered or None, result of the originate job). The caller must call release_ring after it."""
        ring = self.rings.get(x)
        try:
            res = str(await (asyncio.wait_for(asyncio.shield(job), ring["seconds"] + 10) if ring else job))
        except Exception:  # noqa: BLE001
            res = "-ERR SYSTEM"
            # The event socket was lost, not the call: go by the phone that is known to have answered.
            for u, held in (ring["legs"].items() if ring else ()):
                names = [h.get("Event-Name") for h in held]
                if "CHANNEL_ANSWER" in names and "CHANNEL_HANGUP_COMPLETE" not in names:
                    res = "+OK " + u
                    break
        if not res.startswith("+OK"):
            return None, res
        if ring is None:
            return x, res
        leg = res[4:].strip()
        if not UUID_RE.fullmatch(leg):
            return None, "-ERR SYSTEM"
        if ring["cancelled"]:  # answered in the moment it was withdrawn
            await self.stop_phone(ring, leg)
            return None, "-ERR ORIGINATOR_CANCEL"
        return leg, res

    async def release_ring(self, x, leg, report=True):
        """Several phones rang: report the call of the one that answered (leg), or one failed call if none did.
        report=False: nothing to report, the call went on in the app or was withdrawn."""
        self.orig_wait.pop(x, None)
        ring = self.rings.get(x)
        if ring is None or ring["over"]:
            return
        legs = ring["legs"]
        if leg:
            try:
                await self.esl.api(f"uuid_setvar {leg} process_cdr true")  # normally done by the destination
            except Exception as ex:  # noqa: BLE001
                log.warning("call %s: call record not confirmed: %s", leg, type(ex).__name__)
        else:  # prefer a phone that really rang to one that could not be reached
            leg = next((u for u, held in legs.items() if any(
                (h.get("Event-Name") or "").startswith("CHANNEL_PROGRESS") for h in held)), next(iter(legs), None))
        held = legs.get(leg, [])
        while report and held:
            ring["now"] = held.pop(0)
            try:
                await self.on_event(ring["now"])
            except Exception as ex:  # noqa: BLE001
                log.error("call event of %s failed: %s", leg, ex)
        ring["now"], ring["over"] = None, True
        for u in [u for u, h in legs.items() if (u == leg and report) or any(
                k.get("Event-Name") == "CHANNEL_HANGUP_COMPLETE" for k in h)]:
            legs.pop(u)  # the reported call goes on by itself; the others that ended leave nothing to wait for
        if not legs:
            self.rings.pop(x, None)

    async def _originate_job(self, x, job):
        leg, res = await self.ring_result(x, job)
        if await self.first_over(x, leg, res):
            await self.release_ring(x, leg)

    async def originate(self, tid, req):
        fr, to = str(req.get("from_extension", "")), str(req.get("to_number", ""))
        dom = self.domain(tid)
        if not dom:
            return {"ok": False, "code": "invalid", "message": "unknown tenant"}
        if not EXT_RE.match(fr) or await self.esl.api(f"user_exists id {fr} {dom}") != "true":
            return {"ok": False, "code": "unknown_extension", "message": "from_extension is not an extension of this tenant"}
        origin = req.get("origin") or {}
        conn, rec = str(origin.get("connector", "")), str(origin.get("record_id", ""))
        # Agent-first campaigns need the same synthetic destination as automatic campaigns.
        # Only the reserved lab namespace goes directly to the configured test receiver.
        preview_lab = (conn == "dialer" and UUID_RE.fullmatch(rec)
                       and LAB_TRUNK_PREFIX and LAB_TRUNK_PREFIX.startswith("+99900")
                       and to.startswith(LAB_TRUNK_PREFIX) and re.fullmatch(r"\+99900[0-9]{1,10}", to)
                       and re.fullmatch(r"[A-Za-z0-9.-]+:[0-9]{1,5}", LAB_TRUNK_TARGET))
        if not preview_lab and not re.fullmatch(r"[0-9*#]{2,8}", to) and not (NUMBER_RE.match(to) and self.outbound_trunk(tid, to)):
            return {"ok": False, "code": "no_route", "message": "no outbound trunk for this number"}
        for v in (conn, rec):
            if v and not TOKEN_RE.match(v):
                return {"ok": False, "code": "invalid", "message": "bad origin"}
        cid = str(req.get("caller_id_number") or to)
        if not NUMBER_RE.match(cid):
            return {"ok": False, "code": "invalid", "message": "bad caller_id_number"}
        ring = max(5, min(as_int(req.get("ring_timeout_seconds")) or 30, 120))
        x = str(uuid.uuid4())
        fut = asyncio.get_running_loop().create_future()
        self.orig_wait[x] = fut
        vars_ = (f"originate_timeout={ring},ignore_early_media=true,zc_tenant_id={tid},"
                 f"zen_tenant_id={tid},zc_originate=true,zc_from_extension={fr},"
                 f"zc_origin_connector={conn},zc_origin_record_id={rec},origination_caller_id_number={cid},"
                 f"origination_caller_id_name={cid}")
        destination = f"&bridge(sofia/internal/{to}@{LAB_TRUNK_TARGET})" if preview_lab else f"{to} XML {dom}"

        async def unanswered(reported):
            if not reported:  # the phone had no channel at all, so nothing else tells the caller of this command
                at = now_iso()
                d = {"call_id": x, "direction": "outbound", "caller_id_number": cid, "destination_number": to,
                     "extensions": [fr], "started_at": at, **({"origin": {"connector": conn, "record_id": rec}} if conn else {})}
                await self.publish(tid, "started", d, x)
                await self.publish(tid, "ended", {**d, "ended_at": at, "duration_sec": 0, "billsec": 0,
                                                  "hangup_cause": "NO_ANSWER", "recording": False}, x)
        await self.alert_first(
            x, tid, fr, "campaign" if conn == "dialer" else "direct", ring,
            f"bridge:sofia/internal/{to}@{LAB_TRUNK_TARGET} inline" if preview_lab else destination,
            {"zc_originate": "true", "zc_from_extension": fr, "zc_origin_connector": conn, "zc_origin_record_id": rec},
            to, {"connector": conn, "record_id": rec} if conn else None, on_expire=unanswered)
        try:
            job = await self.ring_phones(x, tid, fr, dom, ring, vars_, destination)
        except BaseException:
            self.orig_wait.pop(x, None)
            await self.drop_first(x)
            raise
        reply = self.ring_reply(x)
        if job is None:  # the app answered before a phone rang
            self.orig_wait.pop(x, None)
            return reply
        if x in self.rings:
            asyncio.create_task(self._originate_job(x, job))
        # reply within 3 s even if the phone is slow to ring (the web console waits 4 s)
        done, _ = await asyncio.wait({fut, job}, timeout=3, return_when=asyncio.FIRST_COMPLETED)
        if x in self.replaced:  # the app answered meanwhile
            return {"ok": True, "call_id": self.replaced[x]}
        if fut.done() and fut.result():
            return reply
        if job in done and not job.result().startswith("+OK"):
            self.orig_wait.pop(x, None)
            if self.first_may_wait(x, job.result().replace("-ERR", "").strip()):
                return reply
            await self.drop_first(x)
            return {"ok": False, "code": CAUSES.get(job.result().replace("-ERR", "").strip(), "rejected"),
                    "message": "could not ring from_extension"}
        return reply

    async def busy(self, ext, dom):
        return bool(await self.busy_of([ext], dom))

    async def busy_of(self, exts, dom):
        """Which of these extensions have a call (ringing or talking) on any of their phones."""
        out = await self.esl.api("show channels as json")
        try:
            rows = json.loads(out).get("rows") or []
        except (ValueError, AttributeError):
            return set()

        def on_call(ext):
            me = f"{ext}@{dom}"
            return any(r.get("presence_id") == me or (r.get("cid_num") == ext and r.get("context") == dom)
                       or f"/{me}" in (r.get("name") or "") for r in rows)
        return {ext for ext in exts if on_call(ext)}

    async def send_check_sync(self, ext, dom, event):
        cmd = (f"sendevent NOTIFY\nprofile: internal\nevent-string: {event}\nuser: {ext}\nhost: {dom}\n"
               f"content-type: application/simple-message-summary")
        h, _ = await self.esl.command(cmd)
        log.info("check-sync (%s) sent to %s@%s: %s", event, ext, dom, h.get("Reply-Text", ""))

    async def deferred_sync(self, ext, dom):
        for _ in range(200):  # up to ~10 minutes
            await asyncio.sleep(3)
            if not await self.busy(ext, dom):
                event = self.pending_sync.pop((ext, dom), None)
                if event:
                    await self.send_check_sync(ext, dom, event)
                return
        self.pending_sync.pop((ext, dom), None)

    async def device_check_sync(self, tid, req):
        ext, dom = str(req.get("extension", "")), str(req.get("sip_domain", ""))
        event = str(req.get("event") or "check-sync;reboot=false")
        if self.domain(tid) != dom:
            return {"ok": False, "code": "tenant_mismatch", "message": "sip_domain is not this tenant's"}
        if not EXT_RE.match(ext) or await self.esl.api(f"user_exists id {ext} {dom}") != "true":
            return {"ok": False, "code": "unknown_extension", "message": "no such extension"}
        if event not in CHECK_SYNC_EVENTS:
            return {"ok": False, "code": "invalid", "message": "event must be one of " + ", ".join(sorted(CHECK_SYNC_EVENTS))}
        if await self.busy(ext, dom):
            first = (ext, dom) not in self.pending_sync
            self.pending_sync[(ext, dom)] = event
            if first:
                asyncio.create_task(self.deferred_sync(ext, dom))
            return {"ok": True, "deferred": True}
        await self.send_check_sync(ext, dom, event)
        return {"ok": True, "deferred": False}

    # --- media streams (services/media-gateway) ---------------------------------------------------
    async def gw(self, method, path, body=None):
        """Tiny HTTP/1.1 client for the media gateway's loopback control API."""
        data = json.dumps(body).encode() if body is not None else b""
        r, w = await asyncio.wait_for(asyncio.open_connection(GW_HOST, GW_PORT), 3)
        w.write(f"{method} {path} HTTP/1.1\r\nHost: gw\r\nContent-Type: application/json\r\n"
                f"Content-Length: {len(data)}\r\nConnection: close\r\n\r\n".encode() + data)
        await w.drain()
        raw = await asyncio.wait_for(r.read(), 5)
        w.close()
        head, _, payload = raw.partition(b"\r\n\r\n")
        return int(head.split()[1]), json.loads(payload or b"{}")

    async def media_stream_start(self, tid, req, ai=None):
        call_id = req.get("call_id")
        err = await self.check_call(tid, call_id)
        if err:
            return err
        mode, legs = req.get("mode"), req.get("legs", "caller")
        rate = as_int(req.get("sample_rate")) or 16000
        url, token = str(req.get("url", "")), str(req.get("token", ""))
        if mode not in ("listen", "bidirectional") or legs not in ("caller", "agent", "both") or rate not in (8000, 16000):
            return {"ok": False, "code": "invalid", "message": "mode listen|bidirectional, legs caller|agent|both, sample_rate 8000|16000"}
        if not re.match(r"^wss?://[^\s]{3,500}$", url) or len(token) > 4096:
            return {"ok": False, "code": "invalid", "message": "url must be ws:// or wss://"}
        if mode == "bidirectional" and legs != "caller":
            return {"ok": False, "code": "invalid", "message": "bidirectional streams talk to the caller (legs: caller)"}
        target = await self.agent_on(call_id) if legs == "agent" else call_id
        if not target:
            return {"ok": False, "code": "invalid", "message": "no agent is connected to this call"}
        sid, leg = str(uuid.uuid4()), str(uuid.uuid4())
        # after it, a pci_pause or pci_resume finds the stream itself
        async with self.payment_lock(call_id) if target == call_id else self.payment_locked(call_id, target):
            try:
                held = await self.payment_held(call_id) or target != call_id and await self.payment_held(target)
            except Exception:  # noqa: BLE001
                return {"ok": False, "code": "failed", "message": "payment state unknown, retry before streaming"}
            status, rep = await self.gw("POST", "/streams", {"stream_id": sid, "call_id": call_id, "tenant_id": tid, "mode": mode,
                                                              "legs": legs, "sample_rate": rate, "url": url, "token": token,
                                                              **({} if target == call_id else {"target": target, "leg": leg})})
            if status != 201:
                return {"ok": False, "code": "invalid", "message": rep.get("message", "gateway refused")}
            codec = f"L16@{rate}h@20i"
            dom = self.domain(tid)
            self.streams[sid] = {"call_id": call_id, "target": target, "tid": tid, "mode": mode, "leg": leg, "ai": ai}
            self.stream_legs[leg] = sid
            if held:
                try:
                    st, _ = await self.gw("POST", f"/streams/{sid}/pause", {"reason": "pci"})
                except Exception as ex:  # noqa: BLE001
                    st = type(ex).__name__
                if st != 200:
                    log.error("stream on %s not started: a payment holds the call and the pause was not confirmed: %s", call_id, st)
                    await self.drop_stream(sid)
                    return {"ok": False, "code": "pci_paused", "message": "a payment is being taken on this call"}
        if mode == "bidirectional":
            # the caller leaves whatever it was doing and is bridged to the gateway (zc_media_gw in the dial plan)
            for var, val in (("zc_stream_id", sid), ("zc_gw_leg", leg), ("zc_gw_codec", codec), ("zc_gw_host", f"{SIP_IP}:{GW_SIP_PORT}")):
                await self.esl.api(f"uuid_setvar {call_id} {var} {val}")
            out = await self.esl.api(f"uuid_transfer {call_id} zc_media_gw XML {dom}")
        else:
            # listen: a gateway leg eavesdrops on the call (stock FreeSWITCH mixes both directions)
            try:
                # eavesdrop paces frames at the target's rate: give the gateway leg that rate (the gateway
                # resamples to the requested sample_rate); otherwise FreeSWITCH sends half the frames
                native = as_int(await self.esl.api(f"uuid_getvar {target} read_rate"))
                codec = f"L16@{native if native in (8000, 16000) else rate}h@20i"
                vars_ = (f"origination_uuid={leg},absolute_codec_string='{codec}',process_cdr=false,zc_tenant_id={tid},"
                         f"zc_stream_id={sid},eavesdrop_enable_dtmf=false,origination_caller_id_number=zc-stream")
                # Connected to a customer who is paying while this service is down: the stream ends. Otherwise it is only paused:
                # zc_pci_by says that this service has the payment in hand.
                name, run = monitor.guard(leg, "uuid_kill({})", "${zc_pci_by}")
                if target != call_id:  # nor does it hear whoever this agent has next, see agent_moved
                    run += f"${{uuid_kill(${{cond(${{bridge_uuid}} == {call_id} ? none : {leg})}})}}"
                self.streams[sid]["guards"] = target, name
                out = await self.esl.api(f"uuid_setvar {target} {name} {run}")
                if target != call_id and await self.connected_to(call_id, sure=True) != target:
                    out = "-ERR the agent has left the call"
                if out.startswith("+OK"):
                    out = await self.esl.api(f"originate {{{vars_}}}sofia/internal/zcgw-{sid}@{SIP_IP}:{GW_SIP_PORT} &eavesdrop({target})")
            except Exception as ex:  # noqa: BLE001
                out = f"-ERR no answer from FreeSWITCH: {type(ex).__name__}"  # it can have begun: drop_stream hangs it up
            if sid not in self.streams:  # the agent was connected to somebody else meanwhile (agent_moved)
                out = "-ERR the stream has ended"
        if not out.startswith("+OK"):
            await self.drop_stream(sid)
            return {"ok": False, "code": "call_gone", "message": out[:120]}
        return {"ok": True, "stream_id": sid, "channels": 1, "legs": "mixed" if mode == "listen" and legs == "both" else legs}

    async def drop_stream(self, sid):
        """Nothing is left of a stream that did not begin or must not go on: it is forgotten here first, so that this happens
        once, and what is not confirmed is tried again. Never raises."""
        s = self.streams.pop(sid, None) or {}
        self.stream_legs.pop(s.get("leg"), None)
        leg = s["leg"] if s.get("guards") else None  # only a leg that FreeSWITCH was asked for
        if not await self.stream_over(sid, leg):
            asyncio.create_task(self.drop_again(sid, leg))
        await self.unguard(s)

    async def stream_over(self, sid, leg):
        """Hang up the leg that hears the call and end the stream at the gateway. One of the two is enough: the other follows."""
        over = False
        try:
            over = bool(leg) and (await self.esl.api(f"uuid_kill {leg}")).startswith("+OK")
        except Exception as ex:  # noqa: BLE001
            log.warning("stream %s: the hangup of its leg is not confirmed: %s", sid, type(ex).__name__)
        try:
            st, _ = await self.gw("DELETE", f"/streams/{sid}")
            return over or st in (200, 404)
        except ConnectionRefusedError:
            return True  # no gateway runs, so nothing hears a call through it
        except Exception as ex:  # noqa: BLE001
            log.warning("stream %s: its end is not confirmed by the gateway: %s", sid, type(ex).__name__)
            return over

    async def drop_again(self, sid, leg):
        while True:
            await asyncio.sleep(STREAM_RETRY_S)
            if await self.stream_over(sid, leg):
                return

    async def unguard(self, s):
        if s.get("guards"):
            try:
                await self.esl.api("uuid_setvar %s %s" % s["guards"])
            except Exception:  # noqa: BLE001  (left behind it does nothing: that leg is gone)
                pass

    async def agent_moved(self, a, b):
        """Two legs were connected. A stream that hears the agent of a call ends when that agent has somebody else now.
        FreeSWITCH does this by itself as well (see guards), also while this service is down."""
        for sid, s in list(self.streams.items()):
            if sid in self.streams and s.get("target") in (a, b) and s["call_id"] not in (a, b):
                log.info("stream %s ends: the agent has left the call", sid)
                await self.drop_stream(sid)

    async def check_agent_streams(self, socket):
        """After a restart or a loss of the event socket: the streams that hear an agent, as the gateway knows them, and whether
        their agents have moved on meanwhile. One that cannot be checked goes on, and is asked for again."""
        checked = set()
        while socket == self.monitors.sockets:
            before, sure = set(self.streams), True
            try:
                st, rep = await self.gw("GET", "/stats")
                if st != 200:
                    raise RuntimeError(f"status {st}")
            except ConnectionRefusedError:
                return
            except Exception as ex:  # noqa: BLE001
                log.warning("streams that hear an agent are not known: %s", type(ex).__name__)
                await asyncio.sleep(STREAM_RETRY_S)
                continue
            there = {s["stream_id"]: s for s in rep.get("streams") or [] if s.get("target") and not s.get("closed")}
            for sid, s in there.items():  # all of them, before anything is asked: an agent can be connected at any moment
                if sid not in self.streams and sid not in checked:
                    leg = s.get("leg")
                    self.streams[sid] = {"call_id": s["call_id"], "target": s["target"], "tid": s.get("tenant_id"), "mode": s.get("mode"),
                                         "leg": leg, "ai": None, "guards": (s["target"], monitor.guard(leg, "")[0]) if leg else None}
                    if leg:
                        self.stream_legs[leg] = sid
            for sid, s in list(self.streams.items()):
                if sid in checked or s.get("target") in (None, s["call_id"]):
                    continue
                try:
                    if sid in before and sid not in there or await self.connected_to(s["target"], sure=True) not in (None, s["call_id"]):
                        log.info("stream %s ends: it is over, or the agent has left the call", sid)
                        await self.drop_stream(sid)
                    checked.add(sid)
                except Exception as ex:  # noqa: BLE001
                    sure = False
                    log.warning("stream %s: who the agent is connected to is not known: %s", sid, type(ex).__name__)
            if sure:
                return
            await asyncio.sleep(STREAM_RETRY_S)

    async def media_stream_stop(self, tid, req):
        sid = req.get("stream_id")
        s = self.streams.get(sid)
        if not s:
            return {"ok": False, "code": "invalid", "message": "no such stream"}
        if s["tid"] != tid:
            return {"ok": False, "code": "tenant_mismatch", "message": "stream belongs to another tenant"}
        await self.gw("DELETE", f"/streams/{sid}")  # the gateway sends {type:stop} and hangs up its leg
        return {"ok": True}

    def call_streams(self, call_id):
        """Those that hear this leg: they were started for this call, or for one whose agent it is."""
        return [sid for sid, s in self.streams.items() if call_id in (s["call_id"], s.get("target"))]

    async def streams_on(self, legs):
        """Every stream that may hear one of these legs, also one from before a restart of this service: the gateway knows them all.
        Raises when it does not say."""
        found = dict.fromkeys(sid for u in legs for sid in self.call_streams(u))
        try:
            st, rep = await self.gw("GET", "/stats")
        except ConnectionRefusedError:
            return list(found)  # no gateway runs, so nothing hears a call through it
        if st != 200:
            raise RuntimeError(f"status {st}")
        for s in rep.get("streams") or []:
            if not s.get("closed"):
                if not s.get("call_id"):
                    raise RuntimeError("the gateway does not say whose stream it is")  # one of an older version
                if s["call_id"] in legs or s.get("target") in legs:
                    found[s["stream_id"]] = None
        return list(found)

    def payment_lock(self, call_id):
        """One step at a time on a call for whatever depends on the payment marker: pci_pause, pci_resume, a stream or a
        recording that starts. Otherwise one of them could act on a marker that has just changed."""
        return self.payment_locks.setdefault(call_id, asyncio.Lock())

    @contextlib.asynccontextmanager
    async def payment_locked(self, call_id, *more):
        """The locks of a call and of every leg that its payment reaches: a stream or a payment that starts on the other leg
        waits. Always taken in the same order, so two payments on the same legs cannot wait for each other."""
        need = {call_id, *more} | await self.payment_reach(call_id)
        for last in (False, False, False, True):
            async with contextlib.AsyncExitStack() as held:
                for lock in [self.payment_lock(u) for u in sorted(need)]:
                    await held.enter_async_context(lock)
                now = need | await self.payment_reach(call_id)
                if last or now == need:
                    yield
                    return
            need = now  # it was transferred while this waited

    async def payment_reach(self, call_id):
        """The legs that belong to a payment on this call, other payments that hold one of them, and their legs, as far as is
        known. Never raises."""
        found, ask = set(), {call_id}
        while ask:
            found |= ask
            near = set()
            for u in ask:
                near |= {self.bridged_to.get(u), *self.payment_peers.get(u, ()), *(o for o, legs in self.payment_peers.items() if u in legs)}
                for name in ("bridge_uuid", "signal_bond", "zc_pci_legs", "zc_pci_by"):
                    try:
                        near.update((await self.getvar(u, name) or "").split(","))
                    except Exception:  # noqa: BLE001  (the pause or resume asks again, and says so)
                        pass
            ask = {u for u in near if u and UUID_RE.match(u)} - found
        return found - {call_id}

    async def payment_owners(self, u):
        """The calls whose payments hold this leg: itself, or others that are not over."""
        if await self.getvar(u, "zc_pci_owner") == "true":
            return [u]
        now = (await self.getvar(u, "bridge_uuid"), await self.getvar(u, "signal_bond"))
        return [o for o in sorted(await self.payment_reach(u))
                if await self.getvar(o, "zc_pci_owner") == "true" and (o in now or u in await self.payment_legs(o))]

    async def payment_owner(self, u):
        return next(iter(await self.payment_owners(u)), None)

    async def noted_legs(self, u, name):
        """The legs that a variable of this one names. Raises when that is not known, unless the call is over."""
        v = await self.esl.api(f"uuid_getvar {u} {name}")
        if not v or v.startswith("-ERR"):
            if (await self.esl.api(f"uuid_exists {u}")).strip() != "false":
                raise RuntimeError(f"{name} is not known")
            return []
        if v == "_undef_":
            return []
        legs = v.split(",")
        if not all(UUID_RE.fullmatch(x) for x in legs):  # one that is missing could be the payment that still holds the leg
            raise RuntimeError(f"{name} is not complete")
        return legs

    async def payment_legs(self, u):
        """The other legs that a payment on this call has marked."""
        return await self.noted_legs(u, "zc_pci_legs")

    async def payment_held(self, call_id):
        """Whether a payment pause holds the call: the marker says so, or it may (see `resuming`)."""
        return call_id in self.resuming or await self.getvar(call_id, "zc_pci_paused") == "true"

    async def payment_parts(self, call_id, pause, more=()):
        """Hide the call from everything that listens, or show it again: {recording_masked, streams, failed}. failed
        names what was not confirmed. A pause goes on after a failure, to hide as much as it can. A resume stops at
        the first one, so nothing is shown before the marker is confirmed, and the recording goes on last.
        more: legs that belong to the call beside the one it is connected to. legs: all of them. other: another payment
        holds this call as well, so nothing is shown and that one ends for both."""
        out = {"recording_masked": False, "streams": 0, "failed": [], "legs": [], "other": None}

        async def must(cmd):
            if not (await self.esl.api(cmd)).startswith("+OK"):
                raise RuntimeError("refused")

        async def marker():
            await must(f"uuid_setvar {call_id} zc_pci_paused {'true' if pause else 'false'}")

        async def var(name):
            v = await self.esl.api(f"uuid_getvar {call_id} {name}")
            if not v or v.startswith("-ERR"):
                raise RuntimeError(f"{name} is not known")
            return "" if v == "_undef_" else v

        async def other_leg():
            """The leg this call is connected to is marked too: a phone can transfer it to an extension that is recorded, and
            the dial plan mutes that recording by the marker of the leg it runs on. zc_pci_legs: which legs to clear.
            zc_pci_owner: the payment is taken on this call; a leg without it only follows. zc_pci_by, on such a leg: the calls
            whose payments hold it, so that the end of one does not show what another one hides. zc_pci_joined: it was connected
            after the payment began, so it is not the customer's."""
            unsure, joined, tid = None, set(), None
            if pause:
                near = [*self.payment_peers.get(call_id, ()), self.bridged_to.get(call_id), *more]
                for name in ("zc_pci_legs", "bridge_uuid", "signal_bond"):
                    try:
                        near += (await var(name)).split(",")
                    except Exception as ex:  # noqa: BLE001  (those that are known are hidden all the same)
                        unsure = ex
                legs[:] = [u for u in dict.fromkeys(near) if u and u != call_id and UUID_RE.match(u)]
                self.payment_peers[call_id] = set(legs)
                try:
                    joined = {u for u in legs if u in more} - set(await self.payment_legs(call_id))
                    tid = self.calls[call_id].tid if call_id in self.calls else await self.company(call_id)
                    await must(f"uuid_setvar {call_id} execute_on_pre_bridge {PAYMENT_HOOK}")
                    await must(f"uuid_setvar {call_id} zc_pci_owner true")
                    if legs:
                        await must(f"uuid_setvar {call_id} zc_pci_legs {','.join(legs)}")
                except Exception as ex:  # noqa: BLE001
                    unsure = ex
            else:
                await must(f"uuid_setvar {call_id} execute_on_pre_bridge")
            for u in legs:
                try:
                    await must(f"uuid_setvar {u} zc_pci_paused {'true' if pause else 'false'}")
                    await must(f"uuid_setvar {u} execute_on_pre_bridge{' ' + PAYMENT_HOOK if pause else ''}")
                    if pause:
                        await held_by(u, call_id)
                    if pause and tid:  # it can go on without this call (attended transfer), and only its own payment tells whose it is
                        await must(f"uuid_setvar {u} zc_pci_tenant {tid}")
                    if u in joined or not pause:
                        await must(f"uuid_setvar {u} zc_pci_joined{' true' if pause else ''}")
                except Exception as ex:  # noqa: BLE001
                    try:
                        if await gone(u):
                            continue
                    except Exception:  # noqa: BLE001
                        pass
                    if not pause:
                        raise
                    unsure = ex  # the next leg is marked all the same
            if unsure:
                raise unsure

        async def held_by(u, o):
            by = await self.noted_legs(u, "zc_pci_by")
            if o not in by:
                await must(f"uuid_setvar {u} zc_pci_by {','.join([*by, o])}")

        async def hand_over(o, its, more):
            """The payment on o holds these legs from now on as well."""
            for u in more:
                if not await gone(u):
                    await held_by(u, o)
            its |= more
            await must(f"uuid_setvar {o} zc_pci_legs {','.join(sorted(its - {o}))}")
            self.payment_peers[o] = its - {o}

        async def others():
            """Before the end of a payment: the legs that another payment holds stay hidden, and so does one that is connected
            to such a leg. When one holds this call too, it takes over the legs of this one, and ends for both."""
            noted = await self.payment_legs(call_id)
            now = {self.bridged_to.get(call_id), await var("bridge_uuid"), await var("signal_bond")}
            peer = {u: set(await self.noted_legs(u, "bridge_uuid")) for u in (call_id, *noted)}
            late = [p for p in sorted(set().union(*peer.values()) - set(peer)) if await self.getvar(p, "zc_pci_joined") == "true"]
            if late:  # FreeSWITCH has marked a leg that was just connected, and its event has not come yet
                noted += late
                await must(f"uuid_setvar {call_id} zc_pci_legs {','.join(noted)}")
                peer |= {p: set(await self.noted_legs(p, "bridge_uuid")) for p in late}
            near = await self.payment_reach(call_id) | now | set(noted)
            for u in (call_id, *noted):
                near |= peer[u] | set(await self.noted_legs(u, "zc_pci_by"))
            owners = {}
            for o in sorted(near - {None, "", call_id}):
                if UUID_RE.match(o) and await self.getvar(o, "zc_pci_owner") == "true":
                    owners[o] = {o, *await self.payment_legs(o)}
            for o, its in owners.items():
                if call_id in its or o in now or peer[call_id] & its:
                    await hand_over(o, its, {call_id, *noted} - its)
                    await must(f"uuid_setvar {call_id} zc_pci_owner")
                    out["other"] = o
                    return
            for o, its in owners.items():
                more = {u for u in noted if u not in its and peer[u] & its}
                if more:
                    await hand_over(o, its, more)
            legs[:] = [u for u in noted if not any(u in its for its in owners.values())]

        async def gone(u):
            return (await self.esl.api(f"uuid_exists {u}")).strip() == "false"

        async def leg_recording(u):  # one that already ran on that leg, or began on it during the payment
            try:
                await recording(u)
            except Exception:  # noqa: BLE001
                if not await gone(u):
                    raise

        async def legs_done():  # last, so that a resume that is repeated still finds them
            for u in legs:  # one whose own payment ended earlier: a later one must not find the legs of today
                if not await gone(u):
                    await must(f"uuid_setvar {u} zc_pci_legs")
                    await must(f"uuid_setvar {u} zc_pci_by")
            await must(f"uuid_setvar {call_id} zc_pci_by")
            await must(f"uuid_setvar {call_id} zc_pci_joined")
            await must(f"uuid_setvar {call_id} zc_pci_legs")
            await must(f"uuid_setvar {call_id} zc_pci_owner")

        async def supervisor(leg=call_id):  # a listening supervisor hears silence, or is taken off the call (never raises)
            if not await self.monitors.payment(leg, True):
                raise RuntimeError("may still hear the call")

        async def recording(leg=call_id):
            # A transfer or a reconnect can leave multiple active files. zen_recording names just one.
            # A failed pause still masks all other known targets. A resume must know the full set first.
            seen = set()
            failed = False

            async def change(path):
                nonlocal failed
                if path in seen:
                    return
                seen.add(path)
                if not path.startswith("/") or any(c.isspace() for c in path):
                    failed = True
                    return
                try:
                    await must(f"uuid_record {leg} {'mask' if pause else 'unmask'} {path}")
                except Exception:  # noqa: BLE001
                    if not pause:
                        raise
                    failed = True

            if pause:
                for c, path in list(self.hiding):
                    if c == leg:
                        await change(path)
            try:
                rec = await self.esl.api(f"uuid_getvar {leg} zen_recording")
                state = await self.esl.api(f"uuid_getvar {leg} zc_rec_state")
                if not pause and state not in ("", "_undef_", "recording", "paused", "stopped"):
                    failed = True
                primary = rec if rec not in ("", "_undef_") and state != "stopped" else None
            except Exception:  # noqa: BLE001
                failed, primary, state = True, None, None
            if pause and primary:
                await change(primary)
            running = await self.recordings_on(leg)
            if running is None or (not pause and failed):
                raise RuntimeError("recording inventory not confirmed")
            if not pause:
                if state in ("paused", "stopped"):  # a manual pause/stop must outlast the payment, on the file it was made for
                    mine = await self.paused_by_hand(leg)
                    if not mine:
                        return
                    seen.add(mine)
                elif primary:
                    await change(primary)
            for path in running:
                await change(path)
            if failed:
                raise RuntimeError("not all recordings confirmed")
            out["recording_masked"] |= pause and bool(seen)

        async def stream(sid):
            st, _ = await self.gw("POST", f"/streams/{sid}/{'pause' if pause else 'resume'}", {"reason": "pci"} if pause else {})
            if st not in (200, 404):  # 404: the gateway has no such stream any more, so nothing hears the call there
                raise RuntimeError(f"status {st}")
            out["streams"] += st == 200

        legs = out["legs"]  # the other legs, see other_leg
        streams = self.call_streams(call_id)  # those that are known are paused even if the gateway does not say which there are

        async def known():
            streams.extend(sid for u in legs for sid in self.call_streams(u) if sid not in streams)
            streams[:] = await self.streams_on([call_id, *legs])

        def steps():  # one after the other: known() completes the streams
            if not pause:
                yield "leg", others
                if out["other"]:
                    return
            yield "marker", marker
            if pause:
                yield "supervisor", supervisor
                yield "recording", recording
            yield "leg", other_leg
            if pause:
                for u in legs:
                    yield "supervisor", functools.partial(supervisor, u)
                    yield "leg", functools.partial(leg_recording, u)
            yield "stream", known
            for sid in streams:
                yield "stream", functools.partial(stream, sid)
            if not pause:
                yield "recording", recording
                for u in legs:
                    yield "leg", functools.partial(leg_recording, u)
                yield "leg", legs_done
        for part, step in steps():
            try:
                await step()
            except Exception as ex:  # noqa: BLE001
                log.error("payment %s on %s: %s not confirmed: %s", "pause" if pause else "resume", call_id, part,
                          str(ex) or type(ex).__name__)
                out["failed"].append(part)
                if not pause:
                    break
        return out

    async def pci(self, tid, req, pause):
        call_id = req.get("call_id")
        try:
            err = await self.check_call(tid, call_id)
        except Exception:
            if pause:
                async with self.payment_lock(call_id):  # after a resume that is running, which would let the supervisor back in
                    await self.monitors.payment(call_id, True, tid)
                    if any(m["call_id"] == call_id and m["tid"] == tid for m in self.monitors.live.values()):
                        self.resuming.add(call_id)  # known to be a call of this company: silent until a confirmed resume
            raise
        if err:
            return err
        lock = self.payment_lock(call_id)
        if pause and lock.locked():  # perhaps for seconds: a supervisor stops hearing the call now, and again below
            await self.monitors.payment(call_id, True)
        async with self.payment_locked(call_id):
            try:
                return await self.payment_change(call_id, pause)
            finally:
                if call_id in self.resuming:
                    await self.forget_if_ended(call_id)

    async def forget_if_ended(self, call_id):
        """The hangup may have come before the call was noted in `resuming` or `paying`."""
        try:
            if (await self.esl.api(f"uuid_exists {call_id}")).strip() == "false":
                self.resuming.discard(call_id)
                self.paying.pop(call_id, None)
                self.payment_peers.pop(call_id, None)
        except Exception as ex:  # noqa: BLE001
            log.warning("not known whether %s has ended: %s", call_id, type(ex).__name__)

    async def payment_change(self, call_id, pause, more=()):
        self.resuming.add(call_id)  # also for a pause: until the marker is confirmed, only this says that a payment holds the call
        out = await self.payment_parts(call_id, pause, more)
        failed, legs, other = out.pop("failed"), out.pop("legs"), out.pop("other")
        if pause and "marker" not in failed:
            self.resuming.discard(call_id)
        if other and not failed:
            self.resuming.discard(call_id)  # the marker stays
            return {"ok": False, "code": "still_paused", "failed": ["other_payment"], **out,
                    "message": "another payment holds this call too: the pause ends with that one"}
        if not failed:
            self.resuming.discard(call_id)
            if not pause:  # supervisors last: only now is the payment over everywhere
                self.payment_peers.pop(call_id, None)
                for u in (call_id, *legs):
                    await self.monitors.payment(u, False)
                for u in legs:  # its own payment had ended before this one
                    self.payment_peers.pop(u, None)
                    p = self.paying.pop(u, None)
                    if p:
                        self.say_payment(p["tid"], {"call_id": u, "paused": False, "confirmed": True, "at": now_iso()})
            return {"ok": True, **out}
        if pause and set(failed) == {"supervisor"}:
            return {"ok": False, "code": "monitored", "failed": failed, **out,
                    "message": "a supervisor may still hear this call: do not ask for card details, try again"}
        if pause:
            return {"ok": False, "code": "not_hidden", "failed": failed, **out,
                    "message": "the payment is not hidden everywhere: do not ask for card details, try again"}
        out = await self.payment_parts(call_id, True)  # part of it may be showing again: the pause holds until all is confirmed
        del out["legs"], out["other"]
        if out.pop("failed"):
            return {"ok": False, "code": "not_hidden", "failed": failed, **out,
                    "message": "the payment pause did not end and may not hold everywhere: try again"}
        self.resuming.discard(call_id)  # the marker holds it again
        return {"ok": False, "code": "still_paused", "failed": failed, **out, "message": "the payment pause still holds: try again"}

    async def payment_step(self, tid, req, pause):
        """pci_pause and pci_resume, then call.payment_pause for the screen recorder. The event waits for NATS, so it
        goes out only after everything that hides the payment. A pause is announced with the time it was asked for,
        and also when it was not confirmed everywhere: the payment may go on all the same. A resume is announced only
        when all of it was confirmed; one that left the call possibly heard is announced as an unconfirmed pause."""
        at, out = now_iso(), None
        try:
            out = await self.pci(tid, req, pause)
            return out
        finally:
            call_id = req.get("call_id")
            known = isinstance(call_id, str) and UUID_RE.match(call_id)
            refused = out is not None and out.get("code") in ("invalid", "call_gone", "tenant_mismatch")
            ok = out is not None and out["ok"]
            holds = pause or out is not None and out.get("code") == "not_hidden"
            if known and not refused and holds:
                self.paying[call_id] = {"tid": tid, "ok": ok, "unsure": set()}
                if not ok:
                    asyncio.create_task(self.forget_if_ended(call_id))
            elif ok:
                self.paying.pop(call_id, None)
            if known and not refused and (holds or ok):
                await asyncio.shield(self.say_payment(tid, {"call_id": call_id, "paused": holds, "confirmed": ok,
                                                            "at": at if holds else now_iso()}))

    async def parties(self, tid, req):
        """Who is on a call now, for the screen recorder: an agent who passed the call on is no longer recorded."""
        call_id = req.get("call_id")
        err = await self.check_call(tid, call_id)
        if err:
            return err
        return {"ok": True, "extensions": sorted(await self.call_parties(tid, call_id)),
                "pci": await self.payment_held(call_id)}

    async def on_record_start(self, call_id, path):
        """A recording began while a payment held the call. It is masked at once: whatever has the lock may be waiting for
        the gateway. Under the lock it then ends up as the call does."""
        if not path.startswith(FS_RECORDINGS_DIR + "/"):
            return
        async def at_once():
            try:
                held = await self.payment_held(call_id)
            except Exception:  # noqa: BLE001
                held = True  # not known: hide it first
            return held, await self.mask_or_stop(call_id, path) if held else None
        held, first = await self.telling(call_id, path, at_once())
        if first is False:
            return self.hidden_again(call_id, path)
        if held and first is None:
            self.not_hidden(call_id, path)
        async with self.payment_lock(call_id):
            await self.hide_recording(call_id, path, bool(first))

    async def mask_or_stop(self, call_id, path):
        """Keep card details off a recording. True: masked; False: stopped, as it could not be masked; None: neither is
        confirmed. A command without an answer counts as refused."""
        async def done(cmd):
            try:
                return (await self.esl.api(cmd)).startswith("+OK")
            except Exception as ex:  # noqa: BLE001
                log.warning("%s on %s: %s", " ".join(cmd.split(" ")[::2]), call_id, type(ex).__name__)
                return False
        if await done(f"uuid_record {call_id} mask {path}"):
            return True
        if await done(f"uuid_record {call_id} stop {path}"):
            log.error("recording on %s could not be masked during a payment pause: stopped", call_id)
            await done(f"uuid_setvar {call_id} zc_rec_held {path}")
            await done(f"uuid_setvar {call_id} zc_rec_state stopped")
            return False
        log.error("recording on %s could be neither masked nor stopped during a payment pause", call_id)
        return None  # not noted as stopped, so that the next pci_pause tries again and says so

    async def hide_recording(self, call_id, path, masked=False):
        """Under the lock, for a recording that has started: masked or stopped when a payment pause holds the call, so card
        details are never recorded. pci_resume unmasks it. "open": no pause holds the call; "masked"; "stopped"; None: not
        confirmed, and tried again in the background until it is."""
        state, masked = await self.telling(call_id, path, self.settle_recording(call_id, path, masked), masked)
        if state:
            self.hidden_again(call_id, path, state != "open")
        elif (call_id, path) not in self.hiding:
            self.hiding[(call_id, path)] = asyncio.create_task(self.keep_hiding(call_id, path, masked))
        elif not masked:  # tried again already, perhaps from before it was known here that a payment holds the call
            self.not_hidden(call_id, path)
        return state

    async def settle_recording(self, call_id, path, masked):
        """-> (state, masked), see hide_recording. Never raises: what FreeSWITCH does not answer is not confirmed."""
        try:
            held = await self.payment_held(call_id)
        except Exception:  # noqa: BLE001
            held = None  # not known: hidden for now
        if held is not False:
            done = await self.mask_or_stop(call_id, path)
            if done is False:
                return "stopped", False
            return "masked" if held and done else None, masked or bool(done)
        try:
            if masked and not (await self.getvar(call_id, "zc_rec_state") in ("paused", "stopped")
                               and await self.paused_by_hand(call_id) in (None, path)) \
                    and not (await self.esl.api(f"uuid_record {call_id} unmask {path}")).startswith("+OK"):
                raise RuntimeError("refused")
        except Exception as ex:  # noqa: BLE001
            log.warning("recording on %s is still masked after the payment: %s", call_id, str(ex) or type(ex).__name__)
            return None, True
        return "open", False

    async def paused_by_hand(self, leg):
        """The file of a call whose recording an agent paused or stopped (zc_rec_state). Others may run on it too, after a
        transfer. None: not known, so none of them may be opened."""
        for name in ("zc_rec_held", "zen_recording"):
            v = await self.esl.api(f"uuid_getvar {leg} {name}")
            if not v or v.startswith("-ERR"):
                raise RuntimeError(f"{name} is not known")
            if v != "_undef_":
                return v
        return None

    async def keep_hiding(self, call_id, path, masked):
        """Repeats hide_recording. Meanwhile the agent is told that the payment is not hidden."""
        wait, state = HIDE_RETRY_S, None
        try:
            if not masked:
                self.not_hidden(call_id, path)
            while True:
                await asyncio.sleep(wait)
                wait = min(wait * 2, 5)
                try:
                    if (await self.esl.api(f"uuid_exists {call_id}")).strip() == "false":
                        return
                    async with self.payment_lock(call_id):
                        running = await self.recordings_on(call_id)
                        if running is not None and path not in running:
                            break  # it ended by itself
                        state, masked = await self.settle_recording(call_id, path, masked)
                    if state:
                        break
                except Exception as ex:  # noqa: BLE001
                    log.warning("recording on %s is not hidden yet: %s", call_id, type(ex).__name__)
        finally:
            self.hiding.pop((call_id, path), None)
        self.hidden_again(call_id, path, state != "open")

    async def telling(self, call_id, path, step, masked=False):
        """The result of a step that hides a recording. The agent is told when it takes long, as each command may take 10 s."""
        step = asyncio.ensure_future(step)
        if not (await asyncio.wait({step}, timeout=HIDE_TELL_S))[0] and not masked:
            self.not_hidden(call_id, path)
        return await step

    def payments_on(self, leg):
        """The payments that hide this leg: of the call itself, and of calls that it is or was connected to."""
        return [(o, p) for o, p in self.paying.items() if o == leg or leg in self.payment_peers.get(o, ())]

    def not_hidden(self, call_id, path):
        """During a payment: this recording is not hidden after all. The agent is told once."""
        for owner, p in self.payments_on(call_id):
            if p["ok"] is False:
                continue
            first = not p["unsure"]
            p["unsure"].add((call_id, path))
            if p["ok"] is None:
                p["ok"] = False  # only a new pause can say that all is hidden: what was not before the restart is not known
            if first:
                self.payment_said(owner, p, False)

    def hidden_again(self, call_id, path, held=True):
        for owner, p in self.payments_on(call_id):
            if (call_id, path) in p["unsure"]:
                p["unsure"].discard((call_id, path))
                if held and p["ok"] and not p["unsure"]:
                    self.payment_said(owner, p, True)

    def payment_said(self, call_id, p, sure):
        self.say_payment(p["tid"], {"call_id": call_id, "paused": True, "confirmed": sure, "at": now_iso()})

    async def payment_follows(self, a, b):
        """Two legs were connected. When a payment holds one of them, the other is hidden as well: a recording, a stream or
        a supervisor may be on it already. The agent who has the customer now is told: only somebody who sees the pause can
        end it. On a call that an agent placed, the customer's leg goes on alone after a transfer; the payment is its own then."""
        done = set()
        for u, other in ((a, b), (b, a)):
            try:
                if not all(isinstance(x, str) and UUID_RE.match(x) for x in (u, other)) or u in done or not await self.payment_held(u):
                    continue
                owners = await self.payment_owners(u)
                if other in owners:
                    continue  # its turn comes
                joined = await self.getvar(u, "zc_pci_joined") == "true"
                if owners and u not in owners:
                    for o in owners:
                        await self.payment_again(o, (u, other))
                    if joined or u in self.calls or not all([await self.over(o) for o in owners]):
                        continue  # an agent who asks a colleague: the payment is still theirs
                elif not owners and (joined or u not in self.calls and await self.own_extension(u)):
                    continue  # an agent's phone whose customer has gone: nobody is paying on it
                done |= {u, other}
                await self.payment_again(u, (other,), other)
            except Exception as ex:  # noqa: BLE001
                log.error("payment pause on %s: the next agent was not told: %s", u, str(ex) or type(ex).__name__)

    async def payment_again(self, u, more, agent=None):
        """The pause of a payment once more, with the legs that belong to it now. agent: the leg of whoever has the customer."""
        call = self.calls.get(u)
        tid = call.tid if call else await self.company(u)
        async with self.payment_locked(u, *more):
            if not await self.payment_held(u):
                return
            at, before = now_iso(), self.paying.get(u)
            ok = (await self.payment_change(u, True, more))["ok"]
            if u in self.resuming:
                await self.forget_if_ended(u)
            if not tid or (await self.esl.api(f"uuid_exists {u}")).strip() == "false":
                return
            self.paying[u] = {"tid": tid, "ok": ok, "unsure": set()}
            data = {"call_id": u, "paused": True, "confirmed": ok, "at": at}
            if agent and not (call and call.direction == "internal") and await self.alive(agent):
                ext = await self.own_extension(agent, tid)
                if ext:
                    data["extension"] = ext
                    if call:
                        call.peer_ext = ext
                    else:
                        await self.esl.api(f"uuid_setvar {u} zc_pci_followed true")
            if "extension" in data or not before or bool(before["ok"] and not before["unsure"]) != ok:
                self.say_payment(tid, data)

    async def own_extension(self, leg, tid=None):
        """The extension whose phone this leg is, when it is one of the company: the leg rang it, or it placed the call."""
        ext, dom = await self.getvar(leg, "dialed_user"), (await self.getvar(leg, "dialed_domain") or "").lower()
        own = [self.domain(tid)] if tid else self.tenants.values()
        if EXT_RE.match(ext or "") and dom and dom in [str(d).lower() for d in own]:
            return ext
        ext = await self.placed_by(leg)
        return ext if ext and await self.getvar(leg, "zc_tenant_id") in ([tid] if tid else self.tenants) else None

    async def placed_by(self, leg):
        """The extension that placed the call of this leg. zc_caller_ext says so only on a leg that came from a phone: a
        customer's leg that went through the dial plan (blind transfer) can carry the number of the agent who called it."""
        ext = await self.getvar(leg, "zc_from_extension")
        if not ext and await self.getvar(leg, "direction") == "inbound":
            ext = await self.getvar(leg, "zc_caller_ext")
        return ext if EXT_RE.match(ext or "") else None

    async def company(self, leg):
        """The tenant of a leg. The customer's leg of a call that an agent placed knows it only from a payment."""
        for name in ("zc_tenant_id", "zen_tenant_id", "zc_pci_tenant"):
            tid = await self.getvar(leg, name)
            if tid:
                return tid
        return None

    async def over(self, call_id):
        """Whether a call has ended. The hangup of an agent who transferred the customer can come late."""
        for _ in range(OWN_TRIES):
            if (await self.esl.api(f"uuid_exists {call_id}")).strip() == "false":
                return True
            await asyncio.sleep(0.5)
        return False

    def say_payment(self, tid, data):
        """Sends call.payment_pause, one after the other for each call. Returns the task: hiding a recording must not wait
        for NATS."""
        call_id, before = data["call_id"], self.saying.get(data["call_id"])

        async def say():
            if before:
                await asyncio.wait({before})
            await self.publish(tid, "payment_pause", data, call_id)
        t = self.saying[call_id] = asyncio.create_task(say())
        t.add_done_callback(lambda t: self.saying.pop(call_id) if self.saying.get(call_id) is t else None)
        return t

    async def recordings_on(self, call_id):
        """The files that are being recorded on a call now. None: FreeSWITCH does not say."""
        out = await self.esl.api(f"uuid_buglist {call_id}")
        if "</media-bugs>" not in out:
            return None
        return [t for t in re.findall(r"<target>([^<]+)</target>", out) if t.startswith(FS_RECORDINGS_DIR + "/")]

    def connected(self):
        """The event socket is up, perhaps after a loss or a restart in which events were missed."""
        self.monitors.connected()
        asyncio.create_task(self.denials.connected())
        asyncio.create_task(self.check_agent_streams(self.monitors.sockets))
        asyncio.create_task(self.check_recordings(self.monitors.sockets))

    async def check_recordings(self, socket):
        """A recording that began meanwhile on a call that a payment holds is hidden now."""
        left = None
        while socket == self.monitors.sockets:  # otherwise lost again: the next connection checks
            try:
                if left is None:
                    left = [leg for leg, _, _ in await self.monitors.channels()]
                left = [u for u in left if not await self.check_call_recordings(u)]
                if not left:
                    return
            except Exception as ex:  # noqa: BLE001
                log.error("recordings during payments could not be checked: %s", type(ex).__name__)
            await asyncio.sleep(HIDE_RETRY_S)

    async def check_call_recordings(self, call_id):
        """False: not known, ask again."""
        try:
            if not await self.payment_held(call_id):
                return True
            async with self.payment_lock(call_id):
                if not await self.payment_held(call_id):
                    return True
                known = await self.payment_owner(call_id)
                owner = known or call_id
                tid = await self.company(owner)
                if tid and owner not in self.resuming:
                    self.paying.setdefault(owner, {"tid": tid, "ok": None, "unsure": set()})
                    self.payment_peers.setdefault(owner, set()).update(await self.payment_legs(owner))
                running = await self.recordings_on(call_id)
                if running is None:
                    path = await self.getvar(call_id, "zen_recording") or ""
                    stopped = await self.getvar(call_id, "zc_rec_state") == "stopped"
                    running = [path] if path.startswith(FS_RECORDINGS_DIR + "/") and not stopped else []
                for path in running:
                    await self.hide_recording(call_id, path)
                peer = await self.connected_to(call_id)
                new = peer and (not known or peer != known and peer not in await self.payment_legs(known))
            if new:  # it was transferred meanwhile
                await self.payment_follows(call_id, peer)
            return True
        except Exception as ex:  # noqa: BLE001
            log.error("recordings on %s could not be checked: %s", call_id, type(ex).__name__)
            return False

    async def ai_agent(self, tid, call_id, target):
        """Route the call to an AI voice agent: open a session with the voice runtime, then stream."""
        info = {}
        for var in ("caller_id_number", "destination_number", "zc_contact_id"):
            v = await self.esl.api(f"uuid_getvar {call_id} {var}")
            info[var] = None if not v or v.startswith("-ERR") or v == "_undef_" else v
        rate = target.get("sample_rate", 16000)
        # ADR 0011 §2: {call_id, agent_id, language?, caller_number?, called_number?, contact_id?, flow_id?,
        #               sample_rate? (8000|16000), inputs?, facts?, node?}
        data = {"call_id": call_id, "agent_id": target["value"],
                "sample_rate": rate if rate in (8000, 16000) else 16000}
        if target.get("language"):
            data["language"] = str(target["language"])
        if target.get("direction") == "outbound":
            # a campaign call (call.cmd.dial): the far end is the customer, the channel's caller ID is ours
            data["caller_number"] = str(target.get("caller_number") or "")
            if info["caller_id_number"]:
                data["called_number"] = info["caller_id_number"]
            info["destination_number"] = None  # no voicemail fallback for a customer we called
        else:
            if info["caller_id_number"]:
                data["caller_number"] = info["caller_id_number"]
            if info["destination_number"]:
                data["called_number"] = info["destination_number"]
        if TOKEN_RE.match(info["zc_contact_id"] or ""):
            data["contact_id"] = info["zc_contact_id"]
        if target.get("flow_id") and TOKEN_RE.match(str(target["flow_id"])):
            data["flow_id"] = str(target["flow_id"])
        for k in ("inputs", "facts", "node"):  # objects from the route / IVR node, passed through
            if isinstance(target.get(k), dict) and target[k]:
                data[k] = target[k]
        env = {"specversion": "1.0", "id": uuid7(), "type": "zc.voice.cmd.session_open", "source": SOURCE, "time": now_iso(),
               "tenantid": tid, "correlationid": call_id, "subject": f"call/{call_id}", "datacontenttype": "application/json",
               "dataschema": "zc.voice.cmd.session_open/v1", "data": data}
        try:
            m = await self.nc.request(f"zc.{tid}.voice.cmd.session_open", json.dumps(env).encode(), timeout=VOICE_TIMEOUT)
            rep = json.loads(m.data)
        except Exception:  # noqa: BLE001
            rep = None
        if rep and rep.get("ok") and rep.get("url"):
            # chain when the socket closes without an end frame (ADR 0011 §2): reply fallback, its last_resort,
            # the route's fallback, then voicemail (target.voicemail, else the dialled extension)
            vm = target.get("voicemail") or (info["destination_number"] if EXT_RE.match(info["destination_number"] or "") else None)
            ai = {"agent_id": target["value"], "session_id": rep.get("session_id"),
                  "fallbacks": [f for f in (rep.get("fallback"), rep.get("last_resort"), target.get("fallback"),
                                            {"type": "voicemail", "value": vm} if vm else None)
                                if isinstance(f, dict) and f.get("type") not in (None, "ai_agent")]}
            res = await self.media_stream_start(tid, {"call_id": call_id, "mode": "bidirectional", "legs": "caller",
                                                      "sample_rate": rep.get("sample_rate", data["sample_rate"]), "url": rep["url"],
                                                      "token": rep.get("token", "")}, ai=ai)
            if res.get("ok"):
                await self.publish(tid, "ai_started", {"call_id": call_id, "agent_id": ai["agent_id"],
                                                       "session_id": ai["session_id"], "stream_id": res["stream_id"]}, call_id)
                return {"ok": True, "stream_id": res["stream_id"], "session_id": ai["session_id"]}
        fallback = (rep or {}).get("fallback") or target.get("fallback")
        reason = "no_reply" if rep is None else (rep.get("code") or "refused")
        log.info("ai_agent %s for %s not available (%s)%s", target["value"], call_id, reason, "; fallback" if fallback else "")
        # ADR 0024: the AI is off or down (or the runtime refused): say so on the bus, then send the caller to
        # people (the runtime's handover queue, else the route's or IVR node's fallback)
        moved = None
        if fallback and fallback.get("type") != "ai_agent":
            moved = f"{fallback.get('type')}:{fallback.get('value')}"
        await self.publish(tid, "ai_unavailable", {"call_id": call_id, "agent_id": target["value"], "reason": reason,
                                                   "message": str((rep or {}).get("message") or "")[:200],
                                                   "fallback": moved}, call_id)
        if moved:
            res = await self.transfer(tid, call_id, fallback)
            return {"ok": False, "code": "ai_unavailable", "message": reason, "fallback": res.get("ok", False),
                    "fallback_target": moved}
        await self.esl.api(f"uuid_transfer {call_id} zc_queue_unavailable XML {self.domain(tid)}")
        return {"ok": False, "code": "ai_unavailable", "message": reason}

    async def dial(self, tid, req, env_id=None):
        """call.cmd.dial (ADR 0004 section 4): customer first, call_id chosen by the dialer."""
        if env_id and env_id in self.dial_replies:
            return self.dial_replies[env_id]  # retry of the same envelope: same reply
        rep = await self.dial_place(tid, req)
        if env_id and rep.get("code") not in ("internal",):
            self.dial_replies[env_id] = rep
            if len(self.dial_replies) > 10000:
                for k in list(self.dial_replies)[:2000]:
                    self.dial_replies.pop(k, None)
        return rep

    def clean_ai_on_answer(self, oa):
        """on_answer {type: ai_agent, value: <agent id>, language?, node?, inputs?, fallback?} (ADR 0012 section 10):
        a live answer opens a voice agent session instead of a queue entry. fallback is where the caller goes
        when the AI cannot take the call or the session dies (a queue, by number)."""
        v = str(oa.get("value", ""))
        if not AGENT_RE.match(v):
            return None
        t = {"type": "ai_agent", "value": v}
        if oa.get("language") is not None:
            if not LANG_RE.match(str(oa["language"])):
                return None
            t["language"] = str(oa["language"])
        for k in ("node", "inputs"):
            x = oa.get(k)
            if x is None:
                continue
            if not isinstance(x, dict) or len(x) > 40 or len(json.dumps(x)) > 8000:
                return None
            t[k] = x
        f = oa.get("fallback")
        if f is not None:
            if not isinstance(f, dict) or f.get("type") != "queue" or not QUEUE_RE.match(str(f.get("value", ""))):
                return None
            t["fallback"] = {"type": "queue", "value": str(f["value"])}
        return {"ai_agent": t}

    def clean_on_answer(self, oa):
        if isinstance(oa, dict) and oa.get("type") == "ai_agent":
            return self.clean_ai_on_answer(oa)
        if not isinstance(oa, dict) or oa.get("type") != "queue":
            return None
        v = str(oa.get("value", ""))
        if not (QUEUE_RE.match(v) or UUID_RE.match(v)):
            return None
        out = {"queue_number" if QUEUE_RE.match(v) else "queue_id": v}
        for k, lo, hi in (("priority", 0, 9), ("max_wait_seconds", 0, 86400), ("sticky_seconds", 0, 86400)):
            if oa.get(k) is not None:
                if not (isinstance(oa[k], int) and not isinstance(oa[k], bool) and lo <= oa[k] <= hi):
                    return None
                out[k] = oa[k]
        if oa.get("preferred_extension"):
            if not EXT_RE.match(str(oa["preferred_extension"])):
                return None
            out["preferred_extension"] = str(oa["preferred_extension"])
        t = oa.get("on_timeout")
        if t is not None:
            if not isinstance(t, dict) or t.get("type") not in ("play", "hangup", "queue", "extension", "voicemail"):
                return None
            tv = str(t.get("value", ""))
            if t["type"] != "hangup" and not TOKEN_RE.match(tv):
                return None
            out["on_timeout"] = {"type": t["type"], "value": tv} if t["type"] != "hangup" else {"type": "hangup"}
        return out

    async def dial_place(self, tid, req):
        call_id, to = str(req.get("call_id", "")), str(req.get("to_number", ""))
        if not UUID_RE.match(call_id):
            return {"ok": False, "code": "invalid", "message": "call_id must be a lower-case UUID"}
        if not E164_RE.match(to):
            return {"ok": False, "code": "invalid", "message": "to_number must be E.164"}
        cid, cname = str(req.get("caller_id_number") or ""), str(req.get("caller_id_name") or "")
        if not CID_RE.match(cid):
            return {"ok": False, "code": "invalid_caller_id", "message": "caller_id_number is not a usable number"}
        if not NAME_RE.match(cname):
            cname = ""
        amd = req.get("amd") or {}
        if not isinstance(amd, dict) or (amd.get("enabled") and (
                amd.get("machine_action", "hangup") not in ("hangup", "play")
                or (amd.get("machine_action") == "play" and not PROMPT_RE.match(str(amd.get("prompt", "")))))):
            return {"ok": False, "code": "invalid", "message": "amd: machine_action hangup|play (play needs a prompt id)"}
        on_answer = self.clean_on_answer(req.get("on_answer"))
        if on_answer is None:
            return {"ok": False, "code": "invalid",
                    "message": "on_answer must be {type:queue, value:<queue number|queue_id>, ...} or {type:ai_agent, value:<agent id>, ...}"}
        origin = req.get("origin") or {}
        conn, rec = str(origin.get("connector", "")), str(origin.get("record_id", ""))
        if not isinstance(origin, dict) or any(v and not TOKEN_RE.match(v) for v in (conn, rec)):
            return {"ok": False, "code": "invalid", "message": "bad origin"}
        dom = self.domain(tid)
        if not dom:
            return {"ok": False, "code": "invalid", "message": "unknown tenant"}
        now = time.time()
        for k in [k for k, t in self.dial_ids.items() if now - t > 86400]:
            self.dial_ids.pop(k, None)
        if call_id in self.dial_ids or call_id in self.calls or await self.esl.api(f"uuid_exists {call_id}") == "true":
            return {"ok": False, "code": "duplicate_call_id", "message": "call_id was used before"}
        route = None
        if LAB_TRUNK_PREFIX and LAB_TRUNK_TARGET and to.startswith(LAB_TRUNK_PREFIX):
            route = ("lab", None, to)
        else:
            ob = self.outbound_trunk(tid, to)
            if ob:
                route = ob
        if not route:
            return {"ok": False, "code": "no_route", "message": "no outbound trunk for this number"}
        trunk_id, trunk, send = route
        if trunk is not None:
            if trunk.get("caller_id_mode") == "trunk_number" and trunk.get("caller_id_number"):
                cid = trunk["caller_id_number"]  # 'passthrough' (and 'extension') keep the campaign caller ID
            if trunk.get("max_channels"):
                used = await self.esl.api(f"limit_usage hash zc_trunk {trunk_id}")
                if as_int(used) >= trunk["max_channels"]:
                    return {"ok": False, "code": "capacity", "message": "the trunk's channel limit is reached"}
            if trunk.get("max_outbound"):
                used = await self.esl.api(f"limit_usage hash zc_trunk_out {trunk_id}")
                if as_int(used) >= trunk["max_outbound"]:
                    return {"ok": False, "code": "capacity", "message": "the trunk's outgoing call limit is reached"}
        if sum(1 for d in self.dials.values() if d["tid"] == tid) >= DIAL_MAX_PER_TENANT:
            return {"ok": False, "code": "capacity", "message": f"outbound concurrency cap ({DIAL_MAX_PER_TENANT}) reached"}
        ring = max(5, min(as_int(req.get("ring_timeout_seconds")) or 30, 120))
        self.dial_ids[call_id] = now
        self.dials[call_id] = {"tid": tid, "to": to, "dom": dom, "amd": amd if amd.get("enabled") else None,
                               "on_answer": on_answer, "origin": {"connector": conn, "record_id": rec} if conn else None}
        vars_ = (f"origination_uuid={call_id},originate_timeout={ring},ignore_early_media=true,zc_tenant_id={tid},"
                 f"zen_tenant_id={tid},zc_originate=true,zc_dial=true,zc_origin_connector={conn},zc_origin_record_id={rec},"
                 f"origination_caller_id_number={cid},origination_caller_id_name='{cname or cid}',"
                 f"zc_customer_number={to}")
        if trunk is None:
            dest = f"sofia/internal/{to}@{LAB_TRUNK_TARGET}"
        else:
            # counted with the dialplan's outgoing calls (trunk.usage); CDR direction + trunk (zc_cdr.lua)
            vars_ += (f",zc_trunk_id={trunk_id},zc_leg_trunk={trunk_id},zc_dir=outbound,"
                      f"execute_on_originate_1='limit hash zc_trunk_out {trunk_id} -1',"
                      f"execute_on_originate_2='limit hash zc_trunk {trunk_id} -1'")
            dest = f"sofia/gateway/{trunk['gateway']}/{send}"
        job = await self.esl.bgapi(f"originate {{{vars_}}}{dest} &park()")
        asyncio.create_task(self.dial_job(call_id, job))
        log.info("dial %s placed (%s, ring %ss)", call_id, "lab trunk" if trunk is None else f"trunk {trunk_id}", ring)
        return {"ok": True, "call_id": call_id}

    async def dial_job(self, call_id, job):
        """The originate job ends at answer or failure. A failure before any channel existed leaves no
        hangup event, so forget the call here (the dialer sees no call.* events and times the attempt out)."""
        try:
            res = await asyncio.wait_for(job, 180)
        except asyncio.TimeoutError:
            return
        if not res.startswith("+OK"):
            await asyncio.sleep(2)
            if call_id not in self.calls:
                self.dials.pop(call_id, None)
            log.info("dial %s: %s", call_id, res.strip()[:80])

    async def dial_answered(self, call_id):
        d = self.dials.get(call_id)
        if not d:
            return
        tid, dom = d["tid"], d["dom"]
        try:
            if d["amd"]:
                res = await self.amd(tid, call_id)
                await self.publish(tid, "amd", {"call_id": call_id, "result": res["result"], "detect_ms": res["detect_ms"],
                                                "origin": d["origin"]}, call_id)
                if call_id not in self.dials:
                    return  # hung up during detection
                if res["result"] == "machine":
                    if d["amd"].get("machine_action") == "play":
                        await self.transfer(tid, call_id, {"type": "play", "value": d["amd"]["prompt"]})
                    else:
                        await self.esl.api(f"uuid_kill {call_id} NORMAL_CLEARING")
                    return
            if "ai_agent" in d["on_answer"]:
                # live answer of an AI agent campaign: the voice agent takes the call (ADR 0012 section 10). The
                # session's caller is the customer, not the campaign's caller ID on the channel.
                target = dict(d["on_answer"]["ai_agent"])
                target["caller_number"], target["direction"] = d["to"], "outbound"
                await self.ai_agent(tid, call_id, target)
                return
            # live answer (human / unknown / AMD off): queue entry, as for an inbound queue call (section 5)
            opts = dict(d["on_answer"])
            opts["caller_number"] = d["to"]
            opts.pop("caller_name", None)
            self.enqueue_opts[call_id] = opts
            dest = opts["queue_number"] if "queue_number" in opts else "zc_queue_named"
            out = await self.esl.api(f"uuid_transfer {call_id} {dest} XML {dom}")
            if not out.startswith("+OK"):
                self.enqueue_opts.pop(call_id, None)
        except Exception as ex:  # noqa: BLE001
            log.error("dial %s after answer failed: %s", call_id, ex)

    async def amd(self, tid, call_id):
        """Energy/silence AMD in the media gateway on an eavesdrop leg (mode amd). Returns {result, detect_ms}."""
        t0 = time.monotonic()
        sid, leg = str(uuid.uuid4()), str(uuid.uuid4())
        native = as_int(await self.esl.api(f"uuid_getvar {call_id} read_rate"))
        rate = native if native in (8000, 16000) else 8000
        status, _ = await self.gw("POST", "/streams", {"stream_id": sid, "call_id": call_id, "tenant_id": tid,
                                                         "mode": "amd", "legs": "caller", "sample_rate": rate})
        if status != 201:
            return {"result": "unknown", "detect_ms": 0}
        vars_ = (f"origination_uuid={leg},absolute_codec_string='L16@{rate}h@20i',process_cdr=false,zc_tenant_id={tid},"
                 f"zc_stream_id={sid},eavesdrop_enable_dtmf=false,origination_caller_id_number=zc-amd")
        out = await self.esl.api(f"originate {{{vars_}}}sofia/internal/zcgw-{sid}@{SIP_IP}:{GW_SIP_PORT} &eavesdrop({call_id})")
        lead = int((time.monotonic() - t0) * 1000)  # audio before the leg was up is not analysed
        result = None
        if out.startswith("+OK"):
            while time.monotonic() - t0 < AMD_MAX_S and call_id in self.dials:
                await asyncio.sleep(0.1)
                st, stats = await self.gw("GET", f"/streams/{sid}/stats")
                if st == 200 and stats.get("amd"):
                    result = stats["amd"]
                    break
        try:
            await self.gw("DELETE", f"/streams/{sid}")
        except Exception:  # noqa: BLE001
            pass
        if not result:
            return {"result": "unknown", "detect_ms": int((time.monotonic() - t0) * 1000)}
        log.info("amd %s: %s", call_id, result)
        return {"result": result["result"], "detect_ms": result["detect_ms"] + lead}

    async def on_stream_leg_end(self, e):
        sid = self.stream_legs.pop(e.get("Unique-ID"), None)
        s = self.streams.pop(sid, None) if sid else None
        if not s:
            return
        await self.unguard(s)
        end = None
        try:
            st, stats = await self.gw("GET", f"/streams/{sid}/stats")
            end = (stats or {}).get("end") if st == 200 else None
            await self.gw("DELETE", f"/streams/{sid}")
        except Exception:  # noqa: BLE001
            pass
        ai = s.get("ai")
        if not ai:
            return
        tid, call_id = s["tid"], s["call_id"]
        # ADR 0011: handed off (call.cmd.transfer) -> nothing to do; end frame -> hang up; bare close -> fallback
        if ai.get("handed_off"):
            reason, outcome, action = "handoff", (end or {}).get("outcome") or None, ai["handed_off"]
        elif end:
            reason, outcome, action = end.get("reason") or "ended", end.get("outcome") or None, "hangup"
            await self.esl.api(f"uuid_kill {call_id} NORMAL_CLEARING")
        else:
            reason, outcome, action = "no_end_frame", None, "unavailable"
            alive = await self.check_call(tid, call_id) is None
            if not alive:
                reason, action = "caller_hangup", "none"
            else:
                for fb in ai.get("fallbacks", []):
                    if (await self.transfer(tid, call_id, fb)).get("ok"):
                        action = fb["type"]
                        break
                else:
                    await self.esl.api(f"uuid_transfer {call_id} zc_queue_unavailable XML {self.domain(tid)}")
        log.info("ai session %s on %s ended: %s -> %s", ai.get("session_id"), call_id, reason, action)
        await self.publish(tid, "ai_ended", {"call_id": call_id, "agent_id": ai["agent_id"],
                                             "session_id": ai["session_id"], "stream_id": sid, "reason": reason,
                                             "outcome": outcome, "next": action,
                                             "hangup_cause": e.get("Hangup-Cause")}, call_id)

    # --- call recording by policy or on demand (ADR 0021): services/recordings decides, this carries it out
    @staticmethod
    def rec_roles(call):
        """What each channel of a stereo A-leg recording holds: left = the A-leg's party, right = the other side."""
        if call is None:
            return None
        if call.direction == "internal":
            return ["internal", "internal"]
        if call.direction == "outbound" and not call.dial:
            return ["agent", "customer"]  # an extension called out: the A-leg is the agent's phone
        return ["customer", "agent"]

    async def getvar(self, uid, name):
        v = await self.esl.api(f"uuid_getvar {uid} {name}")
        if name in MUST_KNOW and v not in MUST_KNOW[name]:  # not known is not "no payment" or "not paused"
            if (await self.esl.api(f"uuid_exists {uid}")).strip() != "false":  # unless the call is over
                raise RuntimeError(f"{name} is not known")
        return None if not v or v == "_undef_" or v.startswith("-ERR") else v

    async def recording(self, tid, req):
        call_id, action = req.get("call_id"), req.get("action")
        if action not in ("start", "pause", "resume", "stop"):
            return {"ok": False, "code": "invalid", "message": "action must be start, pause, resume or stop"}
        err = await self.check_call(tid, call_id)
        if err:
            return err
        async with self.payment_lock(call_id):
            return await self.recording_step(tid, req, call_id, action)

    async def no_recording(self, call_id):
        """The call does not count as recorded: its file was named, but nothing was started."""
        try:
            await self.esl.api(f"uuid_setvar {call_id} zen_recording")
        except Exception as ex:  # noqa: BLE001
            log.warning("zen_recording on %s could not be removed: %s", call_id, type(ex).__name__)

    async def recording_step(self, tid, req, call_id, action):
        dom = self.domain(tid)
        if not dom:
            return {"ok": False, "code": "invalid", "message": "tenant has no SIP domain"}
        unsure = {"ok": False, "code": "failed", "message": "the recording rule or state of this call is not known, try again"}
        cur = await self.esl.api(f"uuid_getvar {call_id} zen_recording")
        if cur != "_undef_" and not cur.startswith(FS_RECORDINGS_DIR + "/"):
            return unsure
        cur = None if cur == "_undef_" else cur
        state = await self.getvar(call_id, "zc_rec_state")
        if cur and not state:
            state = "recording"  # started by the dialplan (an extension with record_calls)
        call = self.calls.get(call_id)
        roles = await self.getvar(call_id, "zc_rec_roles")
        roles = roles.split(",") if roles else self.rec_roles(call)

        def rel(p):
            return p[len(FS_RECORDINGS_DIR) + 1:]

        if action == "start":
            try:
                denied = await self.denials.rule(call_id)
                other = None if denied else await self.connected_to(call_id)
                denied = denied or other and await self.denials.rule(other)
            except Exception as ex:  # noqa: BLE001
                log.warning("recording of %s not started: %s", call_id, str(ex) or type(ex).__name__)
                return unsure
            if denied == "caller_opted_out":
                return {"ok": False, "code": denied, "message": "the caller opted out of recording"}
            if denied:
                return {"ok": False, "code": denied, "message": "the caller's queue is set not to record"}
            if state in ("recording", "paused") and not cur:
                return unsure
            if state == "stopped":
                return {"ok": False, "code": "stopped", "message": "recording of this call was stopped"}
            if state in ("recording", "paused"):
                return {"ok": True, "path": rel(cur), "state": state, "already": True, "channel_roles": roles}
            path = f"{FS_RECORDINGS_DIR}/{dom}/{time.strftime('%Y%m%d', time.gmtime())}/{call_id}.wav"
            roles = self.rec_roles(call) or ["customer", "agent"]
            reason = req.get("reason") if req.get("reason") in ("policy", "on_demand") else "policy"
            setvars = [("RECORD_STEREO", "true"), ("zen_recording", path), ("zc_rec_roles", ",".join(roles)),
                       ("zc_rec_reason", reason)]
            if call:
                setvars.append(("zc_rec_direction", call.direction))
            try:  # the path last: with it the call counts as recorded, here and in the dial plan
                for var, val in sorted(setvars, key=lambda s: s[0] == "zen_recording"):
                    if not (await self.esl.api(f"uuid_setvar {call_id} {var} {val}")).startswith("+OK"):
                        raise RuntimeError(f"{var} refused")
            except Exception as ex:  # noqa: BLE001
                log.warning("recording of %s not started: %s", call_id, str(ex) or type(ex).__name__)
                await self.no_recording(call_id)
                return unsure
            try:
                held = await self.payment_held(call_id)
            except Exception:  # noqa: BLE001
                held = True  # not known: muted until it is
            if self.denials.reason(call_id):  # meanwhile
                await self.no_recording(call_id)
                return {"ok": False, "code": self.denials.reason(call_id), "message": "this call must not be recorded"}
            if held:  # started and muted in one command, so that nothing is heard in between, nor if this service stops there
                out = await self.esl.api(f"eval ${{uuid_record({call_id} start {path})}}${{uuid_record({call_id} mask {path})}}")
            else:
                out = await self.esl.api(f"uuid_record {call_id} start {path}")
            if not out.startswith("+OK"):
                for var, _ in setvars[1:]:
                    await self.esl.api(f"uuid_setvar {call_id} {var}")
                log.warning("uuid_record start on %s failed: %s", call_id, out.strip())
                return {"ok": False, "code": "failed", "message": "the recording did not start"}
            await self.esl.api(f"uuid_setvar {call_id} zc_rec_state recording")
            await self.esl.api(f"uuid_setvar {call_id} zc_rec_held")
            state = await self.hide_recording(call_id, path)
            if state != "open":
                if state != "masked":
                    return {"ok": False, "code": "failed", "message": "the recording could not be masked during a payment"}
                return {"ok": True, "path": rel(path), "state": "paused", "pci": True, "already": False, "channel_roles": roles}
            return {"ok": True, "path": rel(path), "state": "recording", "already": False, "channel_roles": roles}

        if not cur or state not in ("recording", "paused"):
            return {"ok": False, "code": "not_recording", "message": "this call is not being recorded"}
        if action == "stop":
            out = await self.esl.api(f"uuid_record {call_id} stop {cur}")
            if not out.startswith("+OK"):
                return {"ok": False, "code": "failed", "message": "the recording did not stop"}
            await self.esl.api(f"uuid_setvar {call_id} zc_rec_held {cur}")
            await self.esl.api(f"uuid_setvar {call_id} zc_rec_state stopped")
            return {"ok": True, "path": rel(cur), "state": "stopped"}
        want = "paused" if action == "pause" else "recording"
        if await self.payment_held(call_id):
            # The audio is masked by a payment pause. A pause is noted, so pci_resume
            # leaves it masked; a resume has to wait for pci_resume.
            if action == "resume":
                return {"ok": False, "code": "pci_paused", "state": "paused", "pci": True,
                        "message": "a payment pause holds the recording; it resumes with pci_resume"}
            await self.esl.api(f"uuid_setvar {call_id} zc_rec_held {cur}")
            await self.esl.api(f"uuid_setvar {call_id} zc_rec_state paused")
            return {"ok": True, "path": rel(cur), "state": "paused", "pci": True, "already": state == "paused"}
        if state == want:
            return {"ok": True, "path": rel(cur), "state": state, "already": True}
        out = await self.esl.api(f"uuid_record {call_id} {'mask' if action == 'pause' else 'unmask'} {cur}")
        if not out.startswith("+OK"):
            return {"ok": False, "code": "failed", "message": f"the recording did not {action}"}
        await self.esl.api(f"uuid_setvar {call_id} zc_rec_held{' ' + cur if want == 'paused' else ''}")
        await self.esl.api(f"uuid_setvar {call_id} zc_rec_state {want}")
        return {"ok": True, "path": rel(cur), "state": want}

    async def on_record_stop(self, e):
        path = e.get("Record-File-Path") or ""
        tid = tenant_of(e)
        if not tid or not path.startswith(FS_RECORDINGS_DIR + "/"):
            return
        rel = path[len(FS_RECORDINGS_DIR) + 1:]
        dur, ch = None, None
        for _ in range(20):  # the file is closed just after the event
            try:
                with open(os.path.join(RECORDINGS_DIR, rel), "rb") as f:
                    hdr = f.read(44)
                    size = os.fstat(f.fileno()).st_size
                if hdr[:4] == b"RIFF" and hdr[8:12] == b"WAVE":
                    ch, rate, bits = struct.unpack("<HI", hdr[22:28])[0], struct.unpack("<I", hdr[24:28])[0], struct.unpack("<H", hdr[34:36])[0]
                    dur = round((size - 44) / (rate * ch * bits / 8), 2)
                    break
            except OSError:
                pass
            await asyncio.sleep(0.25)
        u = e.get("Unique-ID")
        call = self.calls.get(u)
        roles = e.get("variable_zc_rec_roles")
        roles = roles.split(",") if roles else self.rec_roles(call)
        direction = e.get("variable_zc_rec_direction") or (call.direction if call else None)
        # When the audio began, so a screen recording can be lined up with it (the file plays from there).
        stopped = as_int(e.get("Event-Date-Timestamp"))
        started = ts(stopped - round(dur * 1e6)) if stopped and dur else None
        await self.publish(tid, "recording_ready", {"call_id": u, "path": rel, "duration_sec": dur, "channels": ch, "started_at": started,
                                                    "direction": direction, "channel_roles": roles,
                                                    "reason": e.get("variable_zc_rec_reason") or "extension_setting"}, u)

    def clean_enqueue_opts(self, opts):
        if not opts:
            return {}
        if not isinstance(opts, dict):
            return None
        out = {}
        if "required_skills" in opts:
            sk = opts["required_skills"]
            if not isinstance(sk, list) or not all(isinstance(x, str) and re.fullmatch(r"[a-z0-9_]{1,40}", x) for x in sk):
                return None
            out["required_skills"] = sk[:20]
        if opts.get("queue_name") is not None:
            if not QNAME_RE.match(str(opts["queue_name"])):
                return None
            out["queue_name"] = str(opts["queue_name"])
        for k in ("language", "intent"):
            if opts.get(k) is not None:
                if not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", str(opts[k])):
                    return None
                out[k] = str(opts[k])
        if opts.get("priority") is not None:
            if not (isinstance(opts["priority"], int) and 0 <= opts["priority"] <= 9):
                return None
            out["priority"] = opts["priority"]
        return out

    # --- personal voicemail (web-admin asks for the signed-in user's own box) -------------------
    async def vm_box(self, tid, req):
        """(extension, domain) of a voicemail request, or an error reply. The domain comes from the tenant id."""
        ext = str((req or {}).get("extension") or "")
        dom = self.domain(tid)
        if not dom:
            return None, {"ok": False, "code": "unknown_tenant", "message": "this tenant has no phone system domain"}
        if not EXT_RE.match(ext) or (await self.esl.api(f"user_exists id {ext} {dom}")).strip() != "true":
            return None, {"ok": False, "code": "unknown_extension", "message": "no such extension in this tenant"}
        return (ext, dom), None

    async def vm_messages(self, ext, dom, msg_id=None):
        out = await self.esl.api(f"vm_list {ext}@{dom} xml{' ' + msg_id if msg_id else ''}")
        if out.startswith("-ERR"):
            raise RuntimeError(out.strip()[:120])
        return parse_vm_list(out, ext, dom)

    async def vm_list(self, tid, req):
        box, err = await self.vm_box(tid, req)
        if err:
            return err
        msgs = await self.vm_messages(*box)
        return {"ok": True, "extension": box[0], "new": sum(1 for m in msgs if not m["read_at"]), "total": len(msgs), "messages": msgs}

    async def vm_update(self, tid, req):
        box, err = await self.vm_box(tid, req)
        if err:
            return err
        ext, dom = box
        msg_id, action = str(req.get("id") or ""), req.get("action")
        if not UUID_RE.match(msg_id) or action not in ("read", "unread", "delete"):
            return {"ok": False, "code": "invalid", "message": "id must be a message id and action read, unread or delete"}
        # vm_read and vm_delete select by uuid alone (any box), so the message must be found in this box first.
        if not await self.vm_messages(ext, dom, msg_id):
            return {"ok": False, "code": "not_found", "message": "no such message in this mailbox"}
        cmd = f"vm_delete {ext}@{dom} {msg_id}" if action == "delete" else f"vm_read {ext}@{dom} {action} {msg_id}"
        out = await self.esl.api(cmd)
        if not out.startswith("+OK"):
            return {"ok": False, "code": "failed", "message": out.strip()[:120]}
        if action == "delete":
            await self.vmtext.forget(tid, msg_id)
        msgs = await self.vm_messages(ext, dom)
        log.info("voicemail %s@%s %s %s", ext, dom, action, msg_id)
        return {"ok": True, "extension": ext, "id": msg_id, "action": action,
                "new": sum(1 for m in msgs if not m["read_at"]), "total": len(msgs)}

    # --- agent desktop commands from web-admin (published, not requested) -----------------------
    DESK_STATES = {"available": "available", "away": "away", "offline": "logged_out"}

    async def on_desktop(self, msg):
        parts = msg.subject.split(".")  # zc.<tid>.pbx.cmd.<action>
        tid, action = parts[1], parts[-1]
        try:
            env = json.loads(msg.data)
            if not isinstance(env, dict) or env.get("tenantid") != tid or not UUID_RE.match(tid):
                reply = {"ok": False, "code": "invalid", "message": "bad envelope"}
            else:
                reply = await self.desktop(tid, action, env.get("data") or {})
        except ValueError:
            reply = {"ok": False, "code": "invalid", "message": "body must be a JSON object"}
        except Exception as ex:  # noqa: BLE001
            log.error("desktop command %s failed: %s", action, ex)
            reply = {"ok": False, "code": "internal", "message": "command failed"}
        if msg.reply:
            await msg.respond(json.dumps(reply).encode())

    async def desktop(self, tid, action, d):
        """One agent desktop command. The reply says what the phone system did, so the screen never claims more."""
        ext, call_id = str(d.get("agent_extension") or ""), d.get("call_id") or d.get("call_uuid")
        if not EXT_RE.match(ext):
            return {"ok": False, "code": "invalid", "message": "agent_extension is required"}
        if action == "set_state":
            state = self.DESK_STATES.get(d.get("state"))
            if not state:
                return {"ok": False, "code": "invalid", "message": "state must be available, away or offline"}
            data = {"extension": ext, "state": state}
            if state == "away" and isinstance(d.get("reason"), str):
                data["reason"] = d["reason"][:40]  # the ACD knows which reasons exist and refuses others
            body = {"specversion": "1.0", "id": uuid7(), "type": "zc.queue.cmd.agent_state", "source": SOURCE,
                    "time": now_iso(), "tenantid": tid, "datacontenttype": "application/json",
                    "dataschema": "zc.queue.cmd.agent_state/v1", "data": data}
            try:
                m = await self.nc.request(f"zc.{tid}.queue.cmd.agent_state", json.dumps(body).encode(), timeout=2)
                rep = json.loads(m.data)
            except Exception:  # noqa: BLE001
                rep = {"ok": False, "code": "no_acd", "message": "the queue service did not answer"}
            log.info("desktop %s set_state %s -> %s", ext, state, rep.get("state") if rep.get("ok") else rep.get("code"))
            return rep
        if action == "answer":
            return {"ok": False, "code": "unsupported", "message": "answer on the phone"}
        err = await self.check_call(tid, call_id)
        if err:
            return err
        if ext not in await self.call_parties(tid, call_id):
            log.warning("desktop %s %s %s refused: not on this call", ext, action, call_id)
            return {"ok": False, "code": "not_your_call", "message": "this call is not on your extension"}
        if action == "transfer":
            if not EXT_RE.match(str(d.get("target") or "")):
                return {"ok": False, "code": "invalid", "message": "target must be an extension"}
            rep = await self.transfer(tid, call_id, {"type": "extension", "value": str(d["target"])})
        elif action in ("hangup", "hold", "resume"):
            out = await self.esl.api(f"uuid_kill {call_id} NORMAL_CLEARING" if action == "hangup"
                                     else f"uuid_hold {'off ' if action == 'resume' else ''}{call_id}")
            rep = {"ok": True} if out.startswith("+OK") else {"ok": False, "code": "failed", "message": "the phone system refused"}
            if not rep["ok"]:
                log.warning("desktop %s %s %s: %s", ext, action, call_id, out.strip()[:120])
        elif action in ("payment_start", "payment_end"):
            rep = await self.payment_step(tid, {"call_id": call_id}, action == "payment_start")
        else:
            return {"ok": False, "code": "invalid", "message": f"unknown command {action}"}
        log.info("desktop %s %s %s -> %s", ext, action, call_id, "ok" if rep.get("ok") else rep.get("code"))
        return rep

    async def on_desktop_payment(self, msg):
        """In a task of its own: a payment on one call must not keep an agent on another call waiting."""
        t = asyncio.create_task(self.on_desktop(msg))
        self.payment_tasks.add(t)
        t.add_done_callback(self.payment_tasks.discard)

    async def on_command(self, msg):
        parts = msg.subject.split(".")  # zc.<tid>.<domain>.cmd.<action>
        tid, area, action = parts[1], parts[2], parts[-1]
        try:
            body = json.loads(msg.data)
            if not isinstance(body, dict):
                raise ValueError("not an object")
            if "specversion" in body:  # CloudEvents envelope (ADR 0003 / 0005)
                if body.get("tenantid") != tid:
                    reply = {"ok": False, "code": "tenant_mismatch", "message": "envelope tenantid != subject tenant"}
                    raise _Reply(reply)
                if body.get("type") != f"zc.{area}.cmd.{action}":
                    raise _Reply({"ok": False, "code": "invalid", "message": "type does not match subject"})
                req = body.get("data") or {}
            else:
                req = body
            if not UUID_RE.match(tid):
                reply = {"ok": False, "code": "invalid", "message": "bad tenant in subject"}
            elif (area, action) == ("call", "bridge"):
                reply = await self.bridge(tid, req)
            elif (area, action) == ("call", "cancel_bridge"):
                reply = await self.cancel_bridge(tid, req)
            elif (area, action) == ("call", "queue_media"):
                reply = await self.cmd_queue_media(tid, req)
            elif (area, action) == ("call", "parties"):
                reply = await self.parties(tid, req)
            elif (area, action) == ("call", "callback"):
                reply = await self.callback(tid, req)
            elif (area, action) == ("call", "queue_notify"):
                reply = self.mailer.queue_notify(tid, req)
            elif (area, action) == ("call", "transfer"):
                reply = await self.transfer(tid, req.get("call_id"), req.get("target"))
            elif (area, action) == ("call", "originate"):
                reply = await self.originate(tid, req)
            elif (area, action) == ("call", "media_stream_start"):
                reply = await self.media_stream_start(tid, req)
            elif (area, action) == ("call", "media_stream_stop"):
                reply = await self.media_stream_stop(tid, req)
            elif (area, action) == ("call", "pci_pause"):
                reply = await self.payment_step(tid, req, True)
            elif (area, action) == ("call", "pci_resume"):
                reply = await self.payment_step(tid, req, False)
            elif (area, action) == ("call", "monitor"):
                reply = await self.monitors.start(tid, req)
            elif (area, action) == ("call", "monitor_stop"):
                reply = await self.monitors.stop(tid, req)
            elif (area, action) == ("call", "monitor_list"):
                reply = await self.monitors.list(tid, req)
            elif (area, action) == ("call", "recording"):
                reply = await self.recording(tid, req)
            elif (area, action) == ("call", "dial"):
                reply = await self.dial(tid, req, body.get("id") if "specversion" in body else None)
            elif (area, action) == ("pbx", "device_check_sync"):
                reply = await self.device_check_sync(tid, req)
            elif (area, action) == ("pbx", "vm_list"):
                reply = await self.vm_list(tid, req)
            elif (area, action) == ("pbx", "vm_update"):
                reply = await self.vm_update(tid, req)
            elif (area, action) == ("pbx", "registrations"):
                reply = await self.registrations(tid, req)
            elif (area, action) == ("pbx", "phone_calls"):
                reply = await self.phones.calls(tid, req)
            elif (area, action) == ("pbx", "park"):
                reply = await self.phones.park(tid, req)
            elif (area, action) == ("pbx", "parked"):
                reply = await self.phones.parked(tid, req)
            elif (area, action) == ("pbx", "calls_alive"):
                reply = await self.calls_alive(tid, req)
            elif (area, action) == ("pbx", "trunk_check"):
                reply = await self.trunk_check(tid, req)
            elif (area, action) == ("pbx", "vm_retention_run"):
                reply = await self.vmr.command(tid, req)
            else:
                reply = {"ok": False, "code": "invalid", "message": f"unknown command {action}"}
        except _Reply as r:
            reply = r.reply
        except ValueError:
            reply = {"ok": False, "code": "invalid", "message": "body must be a JSON object"}
        except Exception as ex:  # noqa: BLE001
            log.error("command %s.%s failed: %s", area, action, ex)
            reply = {"ok": False, "code": "internal", "message": "command failed"}
        log.info("cmd %s.%s tenant %s -> %s", area, action, tid, reply.get("code", "ok"))
        if msg.reply:
            await msg.respond(json.dumps(reply).encode())


class _Reply(Exception):
    def __init__(self, reply):
        super().__init__(reply.get("code"))
        self.reply = reply


async def ensure_stream(js, name, subjects):
    """Create the stream, or narrow/fix its subjects. Streams must never capture *.cmd.* subjects,
    or JetStream would answer requests with a PubAck before the real responder (ADR 0005 §8)."""
    try:
        info = await js.stream_info(name)
        if sorted(info.config.subjects or []) != sorted(subjects):
            info.config.subjects = subjects
            await js.update_stream(info.config)
            log.info("updated stream %s subjects -> %s", name, subjects)
    except NotFoundError:
        await js.add_stream(StreamConfig(name=name, subjects=subjects, storage=StorageType.FILE,
                                         max_age=7 * 24 * 3600, duplicate_window=120))
        log.info("created stream %s %s", name, subjects)


class Health(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/healthz":
            ok = True
        elif self.path == "/readyz":
            ok = STATE["nats"] and STATE["esl"]
        else:
            self.send_error(404)
            return
        body = json.dumps({"status": "ok" if ok else "unavailable", "published": STATE["published"]}).encode()
        self.send_response(200 if ok else 503)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


async def main():
    srv = ThreadingHTTPServer(("127.0.0.1", int(ENV("HEALTH_PORT", "8099"))), Health)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    async def on_disc():
        STATE["nats"] = False

    async def on_reconn():
        STATE["nats"] = True

    nc = await nats.connect(servers=[ENV("NATS_URL", "nats://127.0.0.1:4222")], user=ENV("NATS_APP_USER"),
                            password=ENV("NATS_APP_PASSWORD"), name="pbx-control", max_reconnect_attempts=-1,
                            disconnected_cb=on_disc, reconnected_cb=on_reconn)
    STATE["nats"] = True
    js = nc.jetstream()
    await ensure_stream(js, STREAM, ["zc.*.call.*"])  # four tokens: events only, never call.cmd.*
    ctl = Control(nc, js)
    ctl.load_tenants()
    import sipcapture
    ctl.capture = sipcapture.Capture(ctl,SIP_IP)
    ctl.capture.start()
    for subj in ("zc.*.call.cmd.*", "zc.*.pbx.cmd.device_check_sync", "zc.*.pbx.cmd.vm_list", "zc.*.pbx.cmd.vm_update",
                 "zc.*.pbx.cmd.registrations", "zc.*.pbx.cmd.trunk_check", "zc.*.pbx.cmd.vm_retention_run", "zc.*.pbx.cmd.calls_alive",
                 "zc.*.pbx.cmd.phone_calls", "zc.*.pbx.cmd.park", "zc.*.pbx.cmd.parked"):
        await nc.subscribe(subj, queue="pbx-control", cb=ctl.on_command)
    for action in ("set_state", "answer", "hold", "resume", "hangup", "transfer"):
        await nc.subscribe(f"zc.*.pbx.cmd.{action}", queue="pbx-control", cb=ctl.on_desktop)
    for action in ("payment_start", "payment_end"):
        await nc.subscribe(f"zc.*.pbx.cmd.{action}", queue="pbx-control", cb=ctl.on_desktop_payment)
    async def on_presence(m):
        parts = m.subject.split(".")
        try:
            ev = json.loads(m.data)
        except ValueError:
            return
        if len(parts) == 5 and ev.get("tenantid") == parts[1] and isinstance(ev.get("data"), dict):
            ctl.xs.on_presence(parts[1], ev["data"])
    await nc.subscribe("zc.*.collab.presence.changed", cb=on_presence)
    asyncio.create_task(ctl.xs.run(STATE))
    asyncio.create_task(ctl.fc.run(STATE))
    asyncio.create_task(ctl.vmr.loop(STATE))
    asyncio.create_task(ctl.vmtext.refresh())
    asyncio.create_task(ctl.mailer.refresh_policies())
    asyncio.create_task(ctl.mailer.run())
    log.info("serving call.cmd.*, pbx.cmd.device_check_sync, pbx.cmd.vm_list|vm_update and pbx.cmd.registrations; lab trunk %s", "on" if LAB_TRUNK_PREFIX and LAB_TRUNK_TARGET else "off")
    asyncio.create_task(ctl.trunk_usage_loop())
    asyncio.create_task(ctl.sweep_loop())
    if ctl.trunk_events.on:
        from trunkmonitor import Monitor
        asyncio.create_task(Monitor(ctl, sip_options).run())
    asyncio.create_task(ctl.trunk_tidy_loop())
    await ctl.esl.run()


if __name__ == "__main__":
    asyncio.run(main())
