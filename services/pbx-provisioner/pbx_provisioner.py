#!/usr/bin/env python3
"""pbx-provisioner: keeps FreeSWITCH's tenant directory and dial plans in step with PostgreSQL.

* Consumes zc.<tenant>.pbx.extension.created|updated|deleted (CloudEvents, ADR 0003) from JetStream
  stream ZC_PBX with the durable consumer pbx-provisioner-ext. The event is only a trigger: the
  current subscribers are always re-read from PostgreSQL (role zen_pbx_provisioner, no HA1 access).
* Re-renders /etc/freeswitch/zen (directory, tenant contexts, public routing), debounced (~2 s),
  then `reloadxml` over the FreeSWITCH event socket on loopback. Deleted extensions also get their
  registrations flushed. Messages are acked only after a successful render + reload.
* Voicemail PINs are generated here for new extensions into the 600 credentials file; nothing
  secret is ever read from or written to NATS.
* Full resync every RESYNC_S seconds as a safety net. GET /healthz, /readyz on 127.0.0.1:HEALTH_PORT.
"""
import asyncio
import hashlib
import json
import logging
import os
import re
import secrets
import signal
import ipaddress
import socket
import tempfile
import urllib.error
import urllib.request
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import nats
import psycopg
from nats.js.api import AckPolicy, ConsumerConfig, DeliverPolicy, StorageType, StreamConfig
from nats.js.errors import NotFoundError

import groups
import render
import trunksecrets

log = logging.getLogger("pbx-provisioner")
logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")

ENV = os.environ.get
NATS_URL = ENV("NATS_URL", "nats://127.0.0.1:4222")
STREAM = "ZC_PBX"
DURABLE = "pbx-provisioner-ext"
FILTER = "zc.*.pbx.extension.*"
TYPES = {"zc.pbx.extension.created", "zc.pbx.extension.updated", "zc.pbx.extension.deleted"}
OUT = Path(ENV("OUT_DIR", "/zen-generated"))
CREDS = Path(ENV("CREDS_FILE", "/secrets/sip-credentials.json"))
SPEC = Path(ENV("SPEC_FILE", "/config/tenants.json"))
DEBOUNCE_S = float(ENV("DEBOUNCE_S", "2"))
MAX_DELAY_S = float(ENV("MAX_DELAY_S", "5"))
RESYNC_S = float(ENV("RESYNC_S", "60"))
# trunks and DIDs (ADR 0014): FreeSWITCH gateways go through the SIP edge (Kamailio) on SIP_IP:5060
SIP_IP = ENV("SIP_IP", "127.0.0.1")
EDGE = f"{SIP_IP}:5060"
KAM_RPC = ENV("KAMAILIO_RPC_URL", "http://127.0.0.1:8088/RPC")
TRIGGER_DURABLE = "pbx-provisioner-trunk-did"
TRIGGER_FILTERS = ("zc.*.pbx.trunk.*", "zc.*.pbx.did.*", "zc.*.pbx.dialing.*", "zc.*.pbx.group.*", "zc.*.pbx.routing.*")
# trunk passwords stored encrypted (168): off = as they are, on = encrypt, decrypt = the way back
TRUNK_KEYS = trunksecrets.Keys(ENV("TRUNK_SECRET_KEYS", ""))
TRUNK_ENC = ENV("TRUNK_SECRET_ENCRYPTION", "off") or "off"
if TRUNK_ENC not in trunksecrets.MODES:
    raise SystemExit("TRUNK_SECRET_ENCRYPTION must be off, on or decrypt")
# IVR flows (ivr-studio owns ZC_IVR): published flows, shared schedules, recordings, dialable IVR numbers (044)
IVR_STREAM = "ZC_IVR"
IVR_DURABLE = "pbx-provisioner-ivr"
IVR_FILTERS = ("zc.*.ivr.flow.*", "zc.*.ivr.schedule.*", "zc.*.ivr.prompt.*", "zc.*.ivr.number.*", "zc.*.ivr.survey.*")
PROMPT_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
PROMPT_LANG_RE = re.compile(r"^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
EXT_RE = re.compile(rf"^{render.EXT_RE}$")

STATE = {"nats": False, "render_ok": False, "last_render": None, "tenants": {},
         "reload_pending": True}  # reload once at start-up: FreeSWITCH may predate the files


# ----------------------------------------------------------------------------- data
def db_conninfo():
    return (f"host={ENV('PGHOST', '127.0.0.1')} port={ENV('PGPORT', '5432')} dbname={ENV('PGDATABASE', 'zenconnect')} "
            f"user={ENV('PGUSER', 'zen_pbx_provisioner')} password={ENV('PGPASSWORD', '')} connect_timeout=5")


# trunk model v2 (027): connection kind, SIP options, limits
TRUNK_V2 = ("kind", "template_id", "auth_username", "sip_domain", "outbound_proxy", "outbound_proxy_port",
            "register_expiry_s", "tls_verify", "srtp", "dtmf_mode", "t38", "allow_refer", "allow_replaces",
            "send_diversion", "identity_header", "privacy", "public_address", "allow_inbound", "allow_outbound",
            "max_inbound", "max_outbound", "max_cps", "max_call_s", "inbound_e164")


# dedicated carrier interface (050, docs/carrier-interface.md): local bind address, static peers, media networks
TRUNK_CARRIER = ("local_bind", "peer_addresses", "media_cidrs")
TRUNK_CARRIER_SQL = ("host(local_bind), ARRAY(SELECT host(p) FROM unnest(peer_addresses) WITH ORDINALITY AS u(p, n) "
                     "ORDER BY n), media_cidrs::text[]")
# The appliance's carrier interface addresses (comma separated IPv4; empty = the feature is off). A trunk
# bound to an address that is not listed here is never used: no gateway, no edge rows, status failed.
CARRIER_IPS = render.carrier_ips(ENV("ZC_CARRIER_IPS", ""), SIP_IP)


def warn_unsupported(trunks):
    """Trunk options the phone system does not have: said once per trunk and option."""
    seen = STATE.setdefault("warned", set())
    for tr in trunks:
        for key, on, what in (("t38", tr.get("t38"), "T.38 fax is not available (fax goes as G.711 audio)"),
                              ("inband", tr.get("dtmf_mode") == "inband",
                               "in-band DTMF is not available (sending RFC 2833 instead)")):
            if on and (tr["id"], key) not in seen:
                log.warning("trunk %s: %s", tr["id"], what)
            (seen.add if on else seen.discard)((tr["id"], key))


def read_db():
    with psycopg.connect(db_conninfo()) as conn, conn.cursor() as cur:
        cur.execute("SELECT id::text, slug, sip_domain FROM tenants WHERE sip_domain IS NOT NULL ORDER BY sip_domain")
        tenants = {tid: {"id": tid, "slug": slug, "sip_domain": dom, "extensions": []} for tid, slug, dom in cur}
        cur.execute("SELECT tenant_id::text, username, coalesce(display_name, ''), record_calls, id "
                    "FROM sip_subscribers ORDER BY username")
        by_sid = {}
        for tid, user, name, rec, sid in cur:
            if tid in tenants:
                e = {"ext": user, "name": name, "record_calls": rec, "sid": sid, "settings": None}
                tenants[tid]["extensions"].append(e)
                by_sid[sid] = e
        read_ext_settings(cur, by_sid)
        read_spoken_language(cur, tenants, by_sid)
        cur.execute("SELECT subscriber FROM pbx_phone_lines()")
        for (sid,) in cur:
            e = by_sid.get(sid)
            if e and (e.get("settings") or {}).get("apps_allowed") is not False:
                e["phone_push"] = True
        cols = ("id", "tenant_id", "name", "host", "port", "transport", "auth_mode", "username", "register",
                "inbound_cidrs", "codecs", "caller_id_mode", "caller_id_number", "is_default_outbound",
                "outbound_prefix", "max_channels", "enabled", "failover_order", "caller_id_name") + TRUNK_V2 \
            + TRUNK_CARRIER
        cur.execute("SELECT id::text, tenant_id::text, name, host, port, transport, auth_mode, username, register, "
                    "inbound_cidrs::text[], codecs, caller_id_mode, caller_id_number, is_default_outbound, "
                    "outbound_prefix, max_channels, enabled, failover_order, caller_id_name, "
                    + ", ".join(TRUNK_V2) + ", " + TRUNK_CARRIER_SQL + " FROM sip_trunks ORDER BY name, id")
        trunks = [dict(zip(cols, row)) for row in cur if row[1] in tenants]
        secrets_, locked, reseal = trunksecrets.read(cur, TRUNK_KEYS, TRUNK_ENC, log)
        cur.execute("SELECT id::text, tenant_id::text, e164, trunk_id::text, target_type, target_value, enabled, "
                    "description, use_as_caller_id FROM did_numbers ORDER BY e164")
        dcols = ("id", "tenant_id", "e164", "trunk_id", "target_type", "target_value", "enabled", "description",
                 "use_as_caller_id")
        dids = [dict(zip(dcols, row)) for row in cur if row[1] in tenants]
        # dialling rules (020): country code, prefixes, emergency numbers/trunk/caller ID
        cur.execute("SELECT tenant_id::text, country_code, national_prefix, international_prefix, emergency_numbers, "
                    "emergency_trunk_id::text, emergency_caller_id FROM tenant_dialing")
        for row in cur:
            if row[0] in tenants:
                tenants[row[0]]["dialing"] = dict(zip(("country_code", "national_prefix", "international_prefix",
                                                       "emergency_numbers", "emergency_trunk_id",
                                                       "emergency_caller_id"), row[1:]))
        read_call_policy(cur, tenants)
        read_groups(cur, tenants)
        read_ivr_numbers(cur, tenants)
        read_feature_codes(cur, tenants)
        read_vm_policy(cur, tenants)
        read_csat_surveys(cur, tenants)
    if reseal:
        try:
            with psycopg.connect(db_conninfo()) as conn:
                trunksecrets.store(conn, reseal, log)
        except psycopg.Error as e:  # calls keep working on the form that is stored; tried again on the next resync
            log.error("stored trunk passwords could not be changed: %s", type(e).__name__)
    for tr in trunks:
        tr["secret_locked"] = tr["id"] in locked
        tenants[tr["tenant_id"]].setdefault("trunks", []).append(tr)
    for d in dids:
        tenants[d["tenant_id"]].setdefault("dids", []).append(d)
    return tenants, trunks, secrets_, dids


def read_call_policy(cur, tenants):
    """Call rules (030-032, 040) per tenant -> tenant["call_policy"] (render.py, "call rules")."""
    cp = {tid: {"rules": [], "rewrites": [], "inbound": [], "lists": [], "classes": [], "profiles": {},
                "ext_profile": {}, "dept_exts": {}, "blocks": [], "settings": {}, "schedules": {}} for tid in tenants}
    try:
        cur.execute("SELECT tenant_id::text, reject_anonymous, max_concurrent_external FROM tenant_call_settings")
    except psycopg.errors.UndefinedTable:
        cur.connection.rollback()
        return  # before 030: no call rules
    for tid, anon, maxc in cur:
        if tid in cp:
            cp[tid]["settings"] = {"reject_anonymous": anon, "max_concurrent_external": maxc}
    cur.execute("SELECT r.tenant_id::text, r.id::text, r.name, r.match_on, r.prefixes, r.lengths, r.from_extensions, "
                "r.from_department_ids::text[], r.action, r.block_message, coalesce((SELECT json_agg(json_build_object("
                "'position', x.position, 'trunk_id', x.trunk_id::text, 'strip', x.strip, 'prepend', x.prepend, "
                "'caller_id', x.caller_id) ORDER BY x.position) FROM outbound_rule_routes x WHERE x.rule_id = r.id), '[]') "
                "FROM outbound_rules r WHERE r.enabled ORDER BY r.priority, r.name")
    cols = ("id", "name", "match_on", "prefixes", "lengths", "from_extensions", "from_department_ids", "action",
            "block_message", "routes")
    for row in cur:
        if row[0] in cp:
            cp[row[0]]["rules"].append(dict(zip(cols, row[1:])))
    cur.execute("SELECT tenant_id::text, direction, trunk_id::text, pattern, replacement FROM number_rewrite_rules "
                "WHERE enabled ORDER BY priority, name")
    for tid, dr, tr, pat, rep_ in cur:
        if tid in cp:
            cp[tid]["rewrites"].append({"direction": dr, "trunk_id": tr, "pattern": pat, "replacement": rep_})
    cur.execute("SELECT tenant_id::text, id::text, name, did_ids::text[], caller_match, caller_patterns, schedule_id::text, "
                "schedule_state, target_type, target_value FROM inbound_rules WHERE enabled ORDER BY priority, name")
    icols = ("id", "name", "did_ids", "caller_match", "caller_patterns", "schedule_id", "schedule_state", "target_type", "target_value")
    for row in cur:
        if row[0] in cp:
            cp[row[0]]["inbound"].append(dict(zip(icols, row[1:])))
    cur.execute("SELECT tenant_id::text, direction, kind, pattern FROM call_number_lists "
                "WHERE expires_at IS NULL OR expires_at > now() ORDER BY pattern")
    for tid, dr, kind, pat in cur:
        if tid in cp:
            cp[tid]["lists"].append({"direction": dr, "kind": kind, "pattern": pat})
    cur.execute("SELECT tenant_id::text, prefix, class FROM dial_class_prefixes ORDER BY prefix")
    for tid, pre, cls in cur:
        if tid in cp:
            cp[tid]["classes"].append((pre, cls))
    cur.execute("SELECT tenant_id::text, id::text, name, allowed_classes, max_call_seconds, max_concurrent, is_default "
                "FROM call_permission_profiles")
    for tid, pid, name, cls, mx, mc, dflt in cur:
        if tid in cp:
            cp[tid]["profiles"][pid] = {"name": name, "allowed_classes": list(cls or []), "max_call_seconds": mx,
                                        "max_concurrent": mc}
            if dflt:
                cp[tid]["default_profile"] = pid
    # who is in which department (033); an extension's own profile, else its departments' by priority
    try:
        cur.execute("SELECT m.tenant_id::text, m.department_id::text, s.username FROM department_members m "
                    "JOIN web_users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id "
                    "JOIN sip_subscribers s ON s.id = u.sip_subscriber_id AND s.tenant_id = m.tenant_id")
        for tid, dep, ext in cur:
            if tid in cp:
                cp[tid]["dept_exts"].setdefault(dep, []).append(ext)
    except psycopg.errors.UndefinedTable:
        cur.connection.rollback()
    cur.execute("SELECT tenant_id::text, department_id::text, profile_id::text FROM department_call_policy "
                "ORDER BY priority, department_id")
    for tid, dep, pid in cur:
        if tid in cp:
            for ext in cp[tid]["dept_exts"].get(dep, []):
                cp[tid]["ext_profile"].setdefault(ext, pid)
    cur.execute("SELECT s.tenant_id::text, s.username, e.profile_id::text FROM extension_call_policy e "
                "JOIN sip_subscribers s ON s.id = e.subscriber_id")
    for tid, ext, pid in cur:
        if tid in cp:
            cp[tid]["ext_profile"][ext] = pid  # its own profile wins
    cur.execute("SELECT tenant_id::text, id::text, subject_type, subject_id, classes, reason, message FROM call_policy_blocks "
                "WHERE lifted_at IS NULL AND (until IS NULL OR until > now()) ORDER BY created_at")
    for tid, bid, st, sid, cls, reason, msg in cur:
        if tid in cp:
            cp[tid]["blocks"].append({"id": bid, "subject_type": st, "subject_id": sid, "classes": list(cls or []),
                                      "reason": reason, "message": msg})
    sched = sorted({r["schedule_id"] for c in cp.values() for r in c["inbound"] if r.get("schedule_id")})
    if sched:
        cur.execute("SELECT s.tenant_id::text, s.id::text, ivr_schedule_doc(s) FROM ivr_schedules s WHERE s.id::text = ANY(%s)", (sched,))
        for tid, sid, doc in cur:
            if tid in cp:
                cp[tid]["schedules"][sid] = doc
    for tid, c in cp.items():
        tenants[tid]["call_policy"] = c


def read_groups(cur, tenants):
    """Departments, ring groups and paging groups (033/034) -> groups.resolve() per tenant. Members of
    a department that records calls are recorded like extensions with record_calls."""
    import datetime as dt
    cur.execute("SELECT id::text, tenant_id::text, timezone, weekly, holidays, override FROM ivr_schedules")
    schedules = {r[0]: {"tenant_id": r[1], "timezone": r[2], "weekly": r[3], "holidays": r[4], "override": r[5]} for r in cur}
    cur.execute("SELECT id::text, tenant_id::text, name, parent_id::text, hours_mode, schedule_id::text, operator_extension, "
                "closed_dest, holiday_dest, pickup_enabled, record_calls, language FROM departments")
    dcols = ("id", "tenant_id", "name", "parent_id", "hours_mode", "schedule_id", "operator_extension", "closed_dest",
             "holiday_dest", "pickup_enabled", "record_calls", "language")
    depts = [dict(zip(dcols, r)) for r in cur]
    cur.execute("SELECT tenant_id::text, department_id::text, extension FROM department_extensions")
    dmembers = list(cur.fetchall())
    cur.execute("SELECT id::text, tenant_id::text, department_id::text, name, number, strategy, ring_seconds, rounds, "
                "caller_id_prefix, ringback, hours_mode, schedule_id::text, no_answer_dest, closed_dest, holiday_dest, enabled "
                "FROM ring_groups")
    gcols = ("id", "tenant_id", "department_id", "name", "number", "strategy", "ring_seconds", "rounds", "caller_id_prefix",
             "ringback", "hours_mode", "schedule_id", "no_answer_dest", "closed_dest", "holiday_dest", "enabled")
    rgs = [dict(zip(gcols, r)) for r in cur]
    cur.execute("SELECT m.ring_group_id::text, s.username, m.external_number FROM ring_group_members m "
                "LEFT JOIN sip_subscribers s ON s.id = m.subscriber_id ORDER BY m.ring_group_id, m.position")
    rg_members = {}
    for gid, ext, num in cur:
        rg_members.setdefault(gid, []).append({"ext": ext} if ext else {"external": num})
    cur.execute("SELECT id::text, tenant_id::text, department_id::text, name, number, mode, allowed_callers, max_seconds, enabled "
                "FROM paging_groups")
    pcols = ("id", "tenant_id", "department_id", "name", "number", "mode", "allowed_callers", "max_seconds", "enabled")
    pgs = [dict(zip(pcols, r)) for r in cur]
    cur.execute("SELECT m.paging_group_id::text, s.username FROM paging_group_members m JOIN sip_subscribers s ON s.id = m.subscriber_id")
    pg_members = {}
    for pid, ext in cur:
        pg_members.setdefault(pid, []).append(ext)
    now = dt.datetime.now(dt.timezone.utc)
    for tid, t in tenants.items():
        groups.resolve(t, {d["id"]: d for d in depts if d["tenant_id"] == tid},
                       [(d, e) for (ti, d, e) in dmembers if ti == tid],
                       [g for g in rgs if g["tenant_id"] == tid], rg_members,
                       [p for p in pgs if p["tenant_id"] == tid], pg_members,
                       {k: v for k, v in schedules.items() if v["tenant_id"] == tid}, now)
        rec = {e for d in t["departments"] if d["record_calls"] for e in d["members"]}
        for e in t["extensions"]:
            if e["ext"] in rec:
                e["record_calls"] = True


def read_ivr_numbers(cur, tenants):
    """Dialable IVR numbers (044) -> t["ivr_numbers"], rendered by render.ivr_numbers_xml()."""
    cur.execute("SELECT to_regclass('public.ivr_numbers') IS NOT NULL")
    if not cur.fetchone()[0]:  # 044 not applied yet: no IVR numbers
        return
    cur.execute("SELECT tenant_id::text, number, flow_id::text, start_node, language, name, enabled, schedule_override "
                "FROM ivr_numbers ORDER BY number")
    cols = ("tenant_id", "number", "flow_id", "start_node", "language", "name", "enabled", "schedule_override")
    for row in cur:
        n = dict(zip(cols, row))
        if n["tenant_id"] in tenants:
            tenants[n["tenant_id"]].setdefault("ivr_numbers", []).append(n)


def read_feature_codes(cur, tenants):
    """Feature codes per tenant (048, view pbx_feature_codes_v) -> tenant["feature_codes"] (features.py).
    Tenants without settings and databases without 048 keep the ZenConnect codes."""
    cur.execute("SELECT to_regclass('public.pbx_feature_codes_v') IS NOT NULL")
    if not cur.fetchone()[0]:
        return
    cur.execute("SELECT tenant_id::text, profile, key, code, operator_extension, status_map, version FROM pbx_feature_codes_v")
    for tid, profile, key, code, oper, smap, version in cur:
        t = tenants.get(tid)
        if t is None or not version:  # version 0 = no settings row: leave the defaults alone
            continue
        fc = t.setdefault("feature_codes", {"profile": profile, "codes": {}, "operator_extension": oper,
                                            "status_map": smap or {}, "version": version})
        fc["codes"][key] = code


def read_vm_policy(cur, tenants):
    """Voicemail policy per tenant (057, pbx_voicemail_policy) -> tenant["vm_policy"] (features.py: mailbox
    quota in the directory, operator key). Tenants without a row and databases without 057 are unchanged."""
    cur.execute("SELECT to_regclass('public.pbx_voicemail_policy') IS NOT NULL")
    if not cur.fetchone()[0]:
        return
    cur.execute("SELECT tenant_id::text, operator_transfer, mailbox_limit_mb, retention_days, version FROM pbx_voicemail_policy")
    for tid, op, mb, days, version in cur:
        t = tenants.get(tid)
        if t is not None:
            t["vm_policy"] = {"operator_transfer": bool(op), "mailbox_limit_mb": mb, "retention_days": days, "version": version}


def read_spoken_language(cur, tenants, by_sid):
    """Language of the system's own voice (158): the company's -> t["language"], a person's own language and time zone
    (web_users, 023) -> e["language"], e["time_zone"] (features.spoken_language)."""
    cur.execute("SELECT to_regclass('public.pbx_spoken_language') IS NOT NULL")
    if not cur.fetchone()[0]:  # 158 not applied yet: English, as before
        return
    cur.execute("SELECT tenant_id::text, language FROM pbx_spoken_language")
    for tid, lang in cur:
        if tid in tenants:
            tenants[tid]["language"] = lang
    cur.execute("SELECT sip_subscriber_id, language, time_zone FROM web_users WHERE sip_subscriber_id IS NOT NULL")
    for sid, lang, zone in cur:
        if sid in by_sid:
            by_sid[sid].update(language=lang, time_zone=zone)


def read_csat_surveys(cur, tenants):
    """Switched-on post-call surveys with a transfer alias (054) -> t["csat_surveys"], rendered by
    render.csat_aliases_xml()."""
    cur.execute("SELECT to_regclass('public.csat_surveys') IS NOT NULL")
    if not cur.fetchone()[0]:  # 054 not applied yet
        return
    cur.execute("SELECT tenant_id::text, flow_id::text, transfer_alias FROM csat_surveys "
                "WHERE enabled AND transfer_alias IS NOT NULL ORDER BY transfer_alias")
    for tid, fid, alias in cur.fetchall():
        if tid in tenants:
            tenants[tid].setdefault("csat_surveys", []).append({"flow_id": fid, "transfer_alias": alias})


def read_ivr():
    """Every published flow -> files for the IVR runtime (pbx-control): ivr/<flow_id>.json =
    ivr_published_flow() (shared schedules inlined), and the recordings it uses at
    ivr/prompts/<tid>/<lang>/<name>.wav, rewritten only when their sha256 changes. Returns the set of
    (tenant_id, flow_id) that are ready. All published flows, not only those a DID points at: IVR numbers
    (044), inbound rules, queue overflow {type: ivr}, transfers between flows and on_timeout returns
    all start flows by id. A DID/number of another tenant than its flow is never ready."""
    ready, files, prompts = set(), {}, set()
    with psycopg.connect(db_conninfo()) as conn, conn.cursor() as cur:
        cur.execute("SELECT tenant_id::text, id::text FROM ivr_flows WHERE published_version IS NOT NULL ORDER BY id")
        want = cur.fetchall()
        for tid, fid in want:
            cur.execute("SELECT ivr_published_flow(%s::uuid)", (fid,))
            row = cur.fetchone()
            doc = row[0] if row else None
            if not isinstance(doc, dict) or doc.get("tenant_id") != tid or not isinstance(doc.get("definition"), dict):
                continue
            ready.add((tid, fid))
            files[OUT / "ivr" / f"{fid}.json"] = json.dumps(doc, indent=1, sort_keys=True) + "\n"
            for p in doc.get("prompts") or []:
                name, lang, sha = str(p.get("name", "")), str(p.get("language", "")), str(p.get("sha256", ""))
                if not PROMPT_NAME_RE.match(name) or not PROMPT_LANG_RE.match(lang):
                    continue
                path = OUT / "ivr" / "prompts" / tid / lang / f"{name}.wav"
                prompts.add(path)
                try:
                    if hashlib.sha256(path.read_bytes()).hexdigest() == sha:
                        continue
                except OSError:
                    pass
                cur.execute("SELECT audio FROM ivr_prompts WHERE tenant_id = %s AND name = %s AND language = %s",
                            (tid, name, lang))
                r = cur.fetchone()
                if r:
                    write_atomic_bytes(path, bytes(r[0]))
                    log.info("IVR recording %s/%s/%s written", tid, lang, name)
    return ready, files, prompts


def write_atomic_bytes(path, data, mode=0o644):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def sync_ivr():
    """Write the IVR runtime files, drop the ones of flows no longer published. Not part of the
    FreeSWITCH config: pbx-control reads them per call, so they never need a reloadxml."""
    ready, files, prompts = read_ivr()
    for path, text in files.items():
        if not path.exists() or path.read_text() != text:
            write_atomic(path, text)
            log.info("IVR flow %s written", path.stem)
    root = OUT / "ivr"
    root.mkdir(parents=True, exist_ok=True)
    for old in root.glob("*.json"):
        if old not in files:
            old.unlink()
            log.info("IVR flow %s removed (unpublished)", old.stem)
    for old in (root / "prompts").glob("*/*/*.wav"):
        if old not in prompts:
            old.unlink()
    return ready


def sync_queue_prompts():
    """Recordings that ACD queues play (intro and comfort prompts, ADR 0005 section 12, acd_queue_prompts() from
    migration 046) -> queue/prompts/<tid>/<lang>/<name>.wav for pbx-control, rewritten only when their sha256
    changes; files no queue uses any more are removed. Before 046 is applied there is nothing to write."""
    root = OUT / "queue" / "prompts"
    want = set()
    with psycopg.connect(db_conninfo()) as conn, conn.cursor() as cur:
        cur.execute("SELECT to_regprocedure('acd_queue_prompts()') IS NOT NULL")
        if not cur.fetchone()[0]:
            return 0
        cur.execute("SELECT tenant_id::text, name, language, sha256 FROM acd_queue_prompts()")
        for tid, name, lang, sha in cur.fetchall():
            if not UUID_RE.match(tid) or not PROMPT_NAME_RE.match(name) or not PROMPT_LANG_RE.match(lang):
                continue
            path = root / tid / lang / f"{name}.wav"
            want.add(path)
            try:
                if hashlib.sha256(path.read_bytes()).hexdigest() == sha:
                    continue
            except OSError:
                pass
            cur.execute("SELECT audio FROM ivr_prompts WHERE tenant_id = %s AND name = %s AND language = %s",
                        (tid, name, lang))
            r = cur.fetchone()
            if r:
                write_atomic_bytes(path, bytes(r[0]))
                log.info("queue recording %s/%s/%s written", tid, lang, name)
    for old in root.glob("*/*/*.wav"):
        if old not in want:
            old.unlink()
    return len(want)


def sync_queue_notify():
    """Queue notification settings pbx-control needs without asking the ACD (ADR 0005 section 13, migration 052):
    voicemail left by callers of a queue (overflow target voicemail <box>) and the e-mail of the user linked to each
    supervisor extension -> queue/notify.json, rewritten only when it changes. Before 052 there is nothing to write.
    {"tenants": {"<tid>": {"voicemail": [{queue_id, name, display_name, number, box, mode, emails,
    supervisor_extensions}], "supervisor_emails": {"<ext>": "<email>"}}}}"""
    path = OUT / "queue" / "notify.json"
    doc = {"tenants": {}}
    with psycopg.connect(db_conninfo()) as conn, conn.cursor() as cur:
        cur.execute("""SELECT count(*) FROM information_schema.columns
                        WHERE table_name = 'acd_queues' AND column_name = 'notify_voicemail'""")
        if not cur.fetchone()[0]:
            return 0
        cur.execute("""SELECT tenant_id::text, id::text, name, display_name, coalesce(number, ''),
                              coalesce(overflow_type, ''), coalesce(overflow_value, ''), notify_voicemail,
                              notify_emails, supervisor_extensions, notify_supervisors
                         FROM acd_queues WHERE enabled ORDER BY tenant_id, name""")
        sups = {}
        for tid, qid, name, disp, number, otype, oval, mode, emails, sup_exts, notify_sups in cur.fetchall():
            if not UUID_RE.match(tid):
                continue
            t = doc["tenants"].setdefault(tid, {"voicemail": [], "supervisor_emails": {}})
            if notify_sups:
                for x in sup_exts or []:
                    sups.setdefault(tid, set()).add(x)
            if mode != "off" and otype == "voicemail" and re.match(r"^[0-9]{2,8}$", oval):
                t["voicemail"].append({"queue_id": qid, "name": name, "display_name": disp, "number": number,
                                       "box": oval, "mode": mode, "emails": list(emails or []),
                                       "supervisor_extensions": list(sup_exts or []) if notify_sups else []})
        for tid, exts in sups.items():
            # Same read as read_ext_settings: the web user linked to the extension's SIP account.
            cur.execute("""SELECT s.username, w.email FROM sip_subscribers s
                             JOIN web_users w ON w.sip_subscriber_id = s.id
                            WHERE s.tenant_id = %s AND s.username = ANY(%s) AND w.email IS NOT NULL""",
                        (tid, sorted(exts)))
            for ext, email in cur.fetchall():
                doc["tenants"][tid]["supervisor_emails"][ext] = email
    text = json.dumps(doc, indent=1, sort_keys=True) + "\n"
    try:
        if path.read_text() == text:
            return len(doc["tenants"])
    except OSError:
        pass
    write_atomic(path, text)
    log.info("queue notification settings written (%d tenants)", len(doc["tenants"]))
    return len(doc["tenants"])


def read_ext_settings(cur, by_sid):
    """Call handling (023-025) per extension: the settings row as stored (to_jsonb keeps this working
    across schema versions), the linked user's mobile/e-mail/team-chat status, greeting kinds, and the
    company schedule its office hours follow."""
    cur.execute("SELECT subscriber_id, to_jsonb(e) FROM extension_settings e")
    for sid, row in cur:
        if sid in by_sid:
            by_sid[sid]["settings"] = row
    cur.execute("SELECT sip_subscriber_id, id::text, mobile, email FROM web_users WHERE sip_subscriber_id IS NOT NULL")
    for sid, uid, mobile, email in cur:
        if sid in by_sid:
            by_sid[sid].update(user_id=uid, mobile=mobile, email=email)
    try:
        cur.execute("SELECT user_id::text, status, status_until FROM collab_profiles")
        chat = {uid: (st, until.isoformat() if until else None) for uid, st, until in cur}
    except psycopg.errors.InsufficientPrivilege:
        cur.connection.rollback()
        chat = {}
        log.warning("no read access to collab_profiles (migration 036); team-chat status comes from events only")
    for e in by_sid.values():
        if e.get("user_id") in chat:
            e["chat"] = chat[e["user_id"]]
    cur.execute("SELECT subscriber_id, kind, sha256 FROM voicemail_greetings")
    for sid, kind, sha in cur:
        if sid in by_sid:
            by_sid[sid].setdefault("greeting_sha", {})[kind] = sha
            by_sid[sid].setdefault("greetings", set()).add(kind)
    sched_ids = {str(e["settings"].get("schedule_id")) for e in by_sid.values()
                 if e.get("settings") and e["settings"].get("hours_mode") == "company" and e["settings"].get("schedule_id")}
    docs = {}
    if sched_ids:
        cur.execute("SELECT s.id::text, ivr_schedule_doc(s) FROM ivr_schedules s WHERE s.id::text = ANY(%s)", (sorted(sched_ids),))
        docs = dict(cur.fetchall())
    for e in by_sid.values():
        st = e.get("settings")
        if st and st.get("hours_mode") == "company":
            e["schedule"] = docs.get(str(st.get("schedule_id")))


def sync_greetings(tenants):
    """Recorded voicemail greetings (024) -> /zen-generated/vm-greetings/<id>/<kind>.wav, written only
    when the stored sha256 differs from the file; files of removed greetings are deleted."""
    root = OUT / "vm-greetings"
    want = {}
    for t in tenants.values():
        for e in t["extensions"]:
            for kind, sha in (e.get("greeting_sha") or {}).items():
                want[(e["sid"], kind)] = sha
    todo = []
    for (sid, kind), sha in want.items():
        f = root / str(sid) / f"{kind}.wav"
        if not f.exists() or hashlib.sha256(f.read_bytes()).hexdigest() != sha:
            todo.append((sid, kind, sha))
    if todo:
        with psycopg.connect(db_conninfo()) as conn, conn.cursor() as cur:
            for sid, kind, sha in todo:
                cur.execute("SELECT audio FROM voicemail_greetings WHERE subscriber_id = %s AND kind = %s", (sid, kind))
                row = cur.fetchone()
                if row and hashlib.sha256(bytes(row[0])).hexdigest() == sha:
                    write_atomic_bytes(root / str(sid) / f"{kind}.wav", bytes(row[0]))
                    log.info("voicemail greeting %s/%s written", sid, kind)
    if root.exists():
        for d in root.iterdir():
            for f in d.glob("*.wav"):
                if (int(d.name) if d.name.isdigit() else None, f.stem) not in want:
                    f.unlink()
                    log.info("voicemail greeting %s/%s removed", d.name, f.stem)
            if d.is_dir() and not any(d.iterdir()):
                d.rmdir()


def sync_sounds(src=None):
    """The recorded system prompts that ship with this service (sounds/README.md) ->
    /zen-generated/sounds/<lang>/<group>/<name>.wav, in FreeSWITCH /etc/freeswitch/zen/sounds. Only files that
    differ are written; prompts that no longer ship are removed. FreeSWITCH opens them per call: no reload."""
    src = src or Path(__file__).with_name("sounds")
    root = OUT / "sounds"
    want = {f.relative_to(src): f for f in src.glob("*/*/*.wav")}
    n = 0
    for rel, f in want.items():
        data, out = f.read_bytes(), root / rel
        if not out.exists() or out.stat().st_size != len(data) or out.read_bytes() != data:
            write_atomic_bytes(out, data)
            n += 1
    for old in root.glob("*/*/*.wav"):
        if old.relative_to(root) not in want:
            old.unlink()
    if n:
        log.info("%d system prompts installed", n)
    return n


def ext_status_doc(tenants):
    """What pbx-control needs to keep each handled extension's status in FreeSWITCH (no secrets: no
    PIN). Only include a mailbox address when a notification setting needs it."""
    exts = {}
    for t in tenants.values():
        for e in t["extensions"]:
            s = e.get("settings")
            if s is None:
                continue
            fwd = render.merge_forwarding(s.get("forwarding"))
            hours = None
            if s.get("hours_mode") == "company":
                hours = e.get("schedule")  # None: schedule gone -> always in hours
            elif s.get("hours_mode") == "own":
                hours = {"timezone": s.get("own_timezone") or "UTC", "weekly": s.get("own_hours") or []}
            mail = s.get("voicemail_email") if s.get("voicemail_email") in ("notify", "attach", "attach_delete") else None
            exts[str(e["sid"])] = {
                "tenant_id": t["id"], "domain": t["sip_domain"], "extension": e["ext"], "user_id": e.get("user_id"),
                "manual_status": s.get("manual_status") or "auto", "status_until": s.get("status_until"),
                "hours": hours, "after_hours_status": s.get("after_hours_status") or "out_of_office",
                "log_out_queues": {st: fwd[st].get("log_out_queues") is True for st in render.STATUSES},
                "ring_groups": {st: bool(fwd[st].get("ring_groups")) for st in render.STATUSES},
                "chat": e.get("chat"),
                "voicemail_email": mail, "missed_call_email": s.get("missed_call_email") is True,
                "email": e.get("email") if mail or s.get("missed_call_email") is True else None,
            }
    # business-hours schedules that inbound rules follow (call rules, 030): pbx-control keeps
    # zc_sch_<id without dashes> = open | closed | holiday
    scheds = {}
    for t in tenants.values():
        for sid, d in ((t.get("call_policy") or {}).get("schedules") or {}).items():
            if d:
                scheds[render.sched_var(sid)] = d
    return {"generated_at": time.time(), "extensions": exts, "schedules": scheds}


def load_features():
    """Ring groups / time conditions per domain. tenants.json is the seed file and, until a PBX
    feature API exists, still the source of these dial-plan features."""
    try:
        spec = json.loads(SPEC.read_text())
    except FileNotFoundError:
        return {}
    return {t["sip_domain"]: {"ring_groups": t.get("ring_groups", []),
                              "shared_voicemail_bytes": t.get("shared_voicemail_bytes"),
                              "time_conditions": t.get("time_conditions", [])} for t in spec.get("tenants", [])}


def write_atomic(path, text, mode=0o644):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def ensure_pins(tenants):
    creds = json.loads(CREDS.read_text()) if CREDS.exists() else {}
    changed = False
    for t in tenants.values():
        dom = creds.setdefault(t["sip_domain"], {})
        for e in t["extensions"]:
            entry = dom.setdefault(e["ext"], {})
            if "vm_pin" not in entry:
                entry["vm_pin"] = f"{secrets.randbelow(10**6):06d}"
                changed = True
    if changed:
        write_atomic(CREDS, json.dumps(creds, indent=2, sort_keys=True) + "\n", 0o600)
    return {d: {u: v.get("vm_pin", "") for u, v in users.items()} for d, users in creds.items()}


def render_all():
    """Read DB, render every tenant. Returns True if any file changed."""
    tenants, trunks, trunk_secrets, dids = read_db()
    try:
        ivr_ready = sync_ivr()
        STATE["ivr_ready"] = ivr_ready
    except Exception as e:  # noqa: BLE001  (keep the last known state; the DIDs still route)
        log.error("IVR flow sync failed: %s", e)
        ivr_ready = STATE.get("ivr_ready", set())
    try:
        sync_queue_prompts()
    except Exception as e:  # noqa: BLE001  (queue prompts are optional: callers still hear the hold music)
        log.error("queue recording sync failed: %s", e)
    try:
        sync_queue_notify()
    except Exception as e:  # noqa: BLE001  (notifications are optional: calls route without them)
        log.error("queue notification settings sync failed: %s", e)
    if not STATE.get("sounds_ready"):  # they only change with a new image, so once per start is enough
        try:
            sync_sounds()
            STATE["sounds_ready"] = True
        except OSError as e:  # tried again with the next change; calls route without them
            log.error("system prompts could not be installed: %s", e)
    features = load_features()
    pins = ensure_pins(tenants)
    try:
        sync_greetings(tenants)
    except Exception as e:  # noqa: BLE001  (greetings are optional: the default prompt plays)
        log.error("voicemail greeting sync failed: %s", e)
    # FreeSWITCH's phrases in Arabic (lang/); its image includes zen/lang/*.xml
    wanted = {OUT / "lang" / f.name: f.read_text(encoding="utf-8") for f in sorted(Path(__file__).with_name("lang").iterdir())}
    if any(f.get("shared_voicemail_bytes") is not None for f in features.values()):
        wanted[OUT / "vm_deposit.lua"] = Path(__file__).with_name("vm_deposit.lua").read_text()
    for t in tenants.values():
        t.update(features.get(t["sip_domain"], {"ring_groups": [], "time_conditions": []}))
        dom = t["sip_domain"]
        wanted[OUT / "directory" / f"{dom}.xml"] = render.directory_xml(t, pins.get(dom, {}))
        tracks = set()
        if re.fullmatch(r"[a-f0-9-]{36}", str(t["id"])):
            for track in ("hold", "queue"):
                path = OUT / "tenant-audio" / t["id"] / f"{track}_music.wav"
                if path.is_file() and path.stat().st_size > 44:
                    tracks.add(track)
        wanted[OUT / "dialplan" / f"{dom}.xml"] = render.dialplan_xml(t, ivr_ready, tracks)
        wanted[OUT / "public" / f"{dom}.xml"] = render.public_xml(t)
    # ADR 0014: carrier calls first in public, then by DID in zen_trunk_in; one gateway per enabled trunk
    wanted[OUT / "public" / "000_zen_carrier.xml"] = render.carrier_public_xml()
    wanted[OUT / "dialplan" / "000_zen_trunk_in.xml"] = render.trunk_in_xml(dids, tenants, trunks, ivr_ready)
    gateways = {}
    for tr in trunks:
        # a trunk bound to an address that is not a carrier interface here gets no gateway: nothing is sent
        if tr["enabled"] and render.carrier_state(tr, CARRIER_IPS) != "missing":
            path = OUT / "gateways" / f"{render.gateway_name(tr)}.xml"
            if tr["secret_locked"]:  # never replace a working gateway by one that cannot sign in
                if not path.is_file():
                    continue
                wanted[path] = path.read_text()
            else:
                wanted[path] = render.gateway_xml(tr, trunk_secrets.get(tr["id"]), EDGE)
            gateways[path] = render.gateway_name(tr)
    # for pbx-control (no secrets): trunk choice for call.cmd.dial, tenant of a gateway for status events
    warn_unsupported(trunks)
    wanted[OUT / "trunks.json"] = json.dumps({tr["id"]: {
        "tenant_id": tr["tenant_id"], "name": tr["name"], "gateway": render.gateway_name(tr), "enabled": tr["enabled"],
        "auth_mode": tr["auth_mode"], "register": tr["register"], "outbound_prefix": tr["outbound_prefix"],
        "is_default_outbound": tr["is_default_outbound"], "caller_id_mode": tr["caller_id_mode"],
        "caller_id_number": tr["caller_id_number"], "max_channels": tr["max_channels"],
        "failover_order": tr["failover_order"], "transport": tr["transport"], "host": tr["host"], "port": tr["port"],
        **{k: tr[k] for k in ("kind", "sip_domain", "outbound_proxy", "outbound_proxy_port", "tls_verify",
                              "allow_inbound", "allow_outbound", "max_inbound", "max_outbound", "max_cps")},
        "local_bind": tr["local_bind"], "peer_addresses": tr["peer_addresses"],
        "carrier": render.carrier_state(tr, CARRIER_IPS)}
        for tr in trunks}, indent=1, sort_keys=True) + "\n"
    # for pbx-control: extensions whose web phone app takes alerts (phonealerts.py)
    lines = {tid: sorted(e["ext"] for e in t["extensions"] if e.get("phone_push")) for tid, t in tenants.items()}
    wanted[OUT / "phone-lines.json"] = json.dumps({k: v for k, v in lines.items() if v}, indent=1, sort_keys=True) + "\n"
    # for pbx-control: inputs of each extension's status (manual, team chat, office hours)
    doc = ext_status_doc(tenants)
    old = STATE.get("ext_status")
    if old is None or old != (doc["extensions"], doc["schedules"]) or not (OUT / "ext-status.json").exists():
        write_atomic(OUT / "ext-status.json", json.dumps(doc, indent=1, sort_keys=True, default=str) + "\n")
        STATE["ext_status"] = (doc["extensions"], doc["schedules"])
    STATE["edge_rows"] = edge_rows(trunks)
    STATE["gw_info"] = {render.gateway_name(tr): (tr["tenant_id"], tr["id"])
                        for tr in trunks if tr["enabled"] and tr["auth_mode"] == "register" and tr["register"]
                        and render.carrier_state(tr, CARRIER_IPS) != "missing"}
    STATE["bind_missing"] = {(tr["tenant_id"], tr["id"], tr["local_bind"]) for tr in trunks
                             if tr["enabled"] and render.carrier_state(tr, CARRIER_IPS) == "missing"}
    gw_changed = set()
    changed = False
    for path, text in wanted.items():
        if not path.exists() or path.read_text() != text:
            write_atomic(path, text)
            changed = True
            if path in gateways:
                gw_changed.add(gateways[path])
    for sub in ("directory", "dialplan", "public", "gateways"):
        (OUT / sub).mkdir(parents=True, exist_ok=True)
        for old in (OUT / sub).glob("*.xml"):
            if old not in wanted:
                old.unlink()
                changed = True
                if sub == "gateways":
                    gw_changed.add(old.stem)
    STATE["gw_changed"] = STATE.get("gw_changed", set()) | gw_changed
    STATE["tenants"] = {tid: t["sip_domain"] for tid, t in tenants.items()}
    n = sum(len(t["extensions"]) for t in tenants.values())
    log.info("rendered %d tenants / %d extensions / %d trunks / %d DIDs (changed=%s)",
             len(tenants), n, len(trunks), len(dids), changed)
    return changed


def edge_rows(trunks, carrier_ips_=None):
    """(grp, ip, mask, port, tag) rows of kamailio_trunk_address.

    grp 1, signalling sources: ip-mode trunks' inbound_cidrs (any port) plus every trunk's resolved host
    at its SIP port (a registered trunk's carrier sends calls from its registrar). Disabled trunks are
    tagged disabled:<id> so the edge refuses them instead of challenging them like a phone, trunks that
    take no incoming calls noinbound:<id>, others <id>[|flags] (edge_tag).
    A disabled trunk's host name is never looked up (no DNS for disabled trunks).

    Trunks bound to a carrier interface (050) add @<local address> to the tag and use only their static
    peer addresses and inbound_cidrs, never DNS; grp 2 holds their media networks (media_cidrs, or the
    peers). A bound trunk that is disabled, or whose address is not a carrier interface here, gets no rows
    at all: the edge drops whatever it sends on the carrier interface without an answer."""
    carrier_ips_ = CARRIER_IPS if carrier_ips_ is None else carrier_ips_
    rows = set()
    for tr in trunks:
        tag = edge_tag(tr)
        state = render.carrier_state(tr, carrier_ips_)
        if state is not None:
            if state != "ready" or not tr["enabled"]:
                continue
            tag = f"{tag}@{tr['local_bind']}"
            port = tr["port"] if (tr.get("transport") or "udp") == "udp" else 0
            for ip in tr["peer_addresses"]:
                rows.add((1, ip, 32, port, tag))
            for c in tr["inbound_cidrs"] or []:
                net = ipaddress.ip_network(c, strict=False)
                rows.add((1, str(net.network_address), net.prefixlen, 0, tag))
            for c in (tr.get("media_cidrs") or [f"{ip}/32" for ip in tr["peer_addresses"]]):
                net = ipaddress.ip_network(c, strict=False)
                rows.add((2, str(net.network_address), net.prefixlen, 0, tr["id"]))
            continue
        for c in tr["inbound_cidrs"] or []:
            net = ipaddress.ip_network(c, strict=False)
            rows.add((1, str(net.network_address), net.prefixlen, 0, tag))
        # over TCP/TLS the carrier's calls come from any source port (a new connection), so any port
        port = tr["port"] if (tr.get("transport") or "udp") == "udp" else 0
        hosts = [(tr["host"], port)]
        if tr.get("outbound_proxy"):  # calls may come back from the carrier's proxy, from any port
            hosts.append((tr["outbound_proxy"], 0))
        for host, hport in hosts:
            try:
                literal = ipaddress.ip_address(host)
            except ValueError:
                literal = None
            if literal is not None:
                rows.add((1, str(literal), 128 if literal.version == 6 else 32, hport, tag))
                continue
            if not tr["enabled"]:
                continue
            try:
                infos = socket.getaddrinfo(host, None, type=socket.SOCK_DGRAM)
            except OSError as e:
                log.warning("trunk %s: cannot resolve %s (%s)", tr["id"], host, e)
                continue
            for info in infos:
                ip = info[4][0]
                rows.add((1, ip, 128 if ":" in ip else 32, hport, tag))
    return sorted(rows)


def edge_tag(tr):
    """The edge's tag of a trunk's addresses (kamailio_trunk_address.tag, 64 chars): disabled:<id>,
    noinbound:<id> (allow_inbound off: OPTIONS answered, calls refused), else <id> with |flags when
    any: R the carrier may transfer (REFER), N refuse INVITE with Replaces, S calls must offer SRTP."""
    if not tr["enabled"]:
        return f"disabled:{tr['id']}"
    if not tr.get("allow_inbound", True):
        return f"noinbound:{tr['id']}"
    flags = ("R" if tr.get("allow_refer") else "") + ("" if tr.get("allow_replaces", True) else "N") \
        + ("S" if tr.get("srtp") == "required" else "")
    return f"{tr['id']}|{flags}" if flags else tr["id"]


def write_edge(rows):
    """Replace the edge's trunk address table; True if it changed."""
    with psycopg.connect(db_conninfo()) as conn, conn.cursor() as cur:
        cur.execute("SELECT grp, ip_addr, mask, port, tag FROM kamailio_trunk_address ORDER BY 1, 2, 3, 4, 5")
        if sorted(tuple(r) for r in cur.fetchall()) == rows:
            return False
        cur.execute("DELETE FROM kamailio_trunk_address")
        for grp, ip, mask, port, tag in rows:
            cur.execute("INSERT INTO kamailio_trunk_address (grp, ip_addr, mask, port, tag) VALUES (%s, %s, %s, %s, %s)",
                        (grp, ip, mask, port, tag))
        conn.commit()
    return True


def kamailio_reload(tries=8, pause=1.0):
    """Reload the edge's address table. Kamailio refuses a reload that comes within a few seconds of
    the previous one (HTTP 500 "ongoing reload"); wait and try again rather than leave the edge on the
    old table until the next resync (a deleted trunk would keep its carrier rows for a minute)."""
    for attempt in range(tries):
        req = urllib.request.Request(KAM_RPC, data=json.dumps({"jsonrpc": "2.0", "method": "permissions.addressReload",
                                                              "id": 1}).encode(), headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                body = json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            reason = e.read().decode(errors="replace") if e.fp else ""
            if e.code == 500 and attempt + 1 < tries and ("ongoing reload" in str(e) or "ongoing reload" in reason):
                time.sleep(pause)
                continue
            raise
        if "error" in body:
            if "ongoing reload" in json.dumps(body["error"]) and attempt + 1 < tries:
                time.sleep(pause)
                continue
            raise RuntimeError(f"kamailio addressReload: {body['error']}")
        return


TRUNK_STATES = {"up", "down", "registering", "failed", "unknown"}


def write_trunk_status(tid, trunk_id, state, last_error):
    with psycopg.connect(db_conninfo()) as conn, conn.cursor() as cur:
        cur.execute("""INSERT INTO sip_trunk_status (trunk_id, tenant_id, state, last_error, updated_at)
                       SELECT %s, %s, %s, %s, now() WHERE EXISTS (SELECT 1 FROM sip_trunks WHERE id = %s AND tenant_id = %s)
                       ON CONFLICT (trunk_id) DO UPDATE SET state = EXCLUDED.state, last_error = EXCLUDED.last_error,
                                                            updated_at = now()""",
                    (trunk_id, tid, state, (last_error or None) and str(last_error)[:500], trunk_id, tid))
        conn.commit()


# ----------------------------------------------------------------------------- FreeSWITCH ESL
async def esl_api(cmd):
    reader, writer = await asyncio.wait_for(
        asyncio.open_connection(ENV("FS_ESL_HOST", "127.0.0.1"), int(ENV("FS_ESL_PORT", "8021"))), 5)

    async def frame():
        headers = {}
        while True:
            line = (await reader.readline()).decode().rstrip("\r\n")
            if not line:
                if headers:
                    break
                continue
            k, _, v = line.partition(":")
            headers[k.strip()] = v.strip()
        body = b""
        if "Content-Length" in headers:
            body = await reader.readexactly(int(headers["Content-Length"]))
        return headers, body.decode()

    try:
        await frame()  # auth/request
        writer.write(f"auth {ENV('FS_ESL_PASSWORD', '')}\n\n".encode())
        await writer.drain()
        h, _ = await frame()
        if not h.get("Reply-Text", "").startswith("+OK"):
            raise RuntimeError("ESL auth failed")
        writer.write(f"api {cmd}\n\n".encode())
        await writer.drain()
        _, body = await asyncio.wait_for(frame(), 15)
        return body.strip()
    finally:
        writer.close()


async def apply(deleted=()):
    loop = asyncio.get_running_loop()
    if await loop.run_in_executor(None, render_all):
        STATE["reload_pending"] = True
    # Reload until one succeeds: if FreeSWITCH was not reachable when the files changed (e.g. it
    # started with an empty config dir), a later unchanged render must still load them.
    if STATE["reload_pending"]:
        out = await esl_api("reloadxml")
        if "+OK" not in out:
            raise RuntimeError(f"reloadxml: {out[:200]}")
        STATE["reload_pending"] = False
        log.info("FreeSWITCH reloadxml ok")
    # gateways: drop changed/removed ones, then rescan loads the current files (new or changed)
    if STATE.get("gw_changed"):
        for gw in sorted(STATE["gw_changed"]):
            await esl_api(f"sofia profile internal killgw {gw}")
        await asyncio.sleep(0.5)
        await esl_api("sofia profile internal rescan")
        log.info("gateways reloaded: %s", ", ".join(sorted(STATE["gw_changed"])))
        # a (re)loaded registering trunk shows "registering" until FreeSWITCH reports it up or failed
        for gw in sorted(STATE["gw_changed"]):
            if gw in STATE.get("gw_info", {}):
                tid, trunk_id = STATE["gw_info"][gw]
                try:
                    await asyncio.get_running_loop().run_in_executor(None, write_trunk_status, tid, trunk_id,
                                                                     "registering", None)
                except Exception as e:  # noqa: BLE001
                    log.warning("trunk status write failed: %s", e)
        STATE["gw_changed"] = set()
    # bound trunks whose address is not a carrier interface here: say why nothing is sent (once per change)
    for tid, trunk_id, bind in sorted(STATE.get("bind_missing", set()) - STATE.get("bind_reported", set())):
        try:
            await loop.run_in_executor(None, write_trunk_status, tid, trunk_id, "failed",
                                       f"local address {bind} is not a carrier interface on this appliance")
            log.warning("trunk %s: local address %s is not in ZC_CARRIER_IPS; the trunk is not used", trunk_id, bind)
        except Exception as e:  # noqa: BLE001
            log.warning("trunk status write failed: %s", e)
    STATE["bind_reported"] = set(STATE.get("bind_missing", set()))
    if STATE.get("edge_rows") is not None and (await loop.run_in_executor(None, write_edge, STATE["edge_rows"])
                                               or STATE.get("edge_reload_pending")):
        STATE["edge_reload_pending"] = True
        await loop.run_in_executor(None, kamailio_reload)
        STATE["edge_reload_pending"] = False
        log.info("edge trusts %d carrier address rows", len(STATE["edge_rows"]))
    for tid, ext in deleted:
        dom = STATE["tenants"].get(tid)
        if dom:
            await esl_api(f"sofia profile internal flush_inbound_reg {ext}@{dom}")
            log.info("flushed registrations of deleted extension %s@%s", ext, dom)
    STATE["render_ok"] = True
    STATE["last_render"] = time.time()


# ----------------------------------------------------------------------------- events
def validate(msg):
    """Returns (event, None) or (None, reason). Never logs the payload."""
    parts = msg.subject.split(".")
    if len(parts) != 5 or parts[0] != "zc" or parts[2] != "pbx" or parts[3] != "extension":
        return None, "bad subject"
    try:
        ev = json.loads(msg.data)
    except ValueError:
        return None, "not JSON"
    if ev.get("specversion") != "1.0" or not ev.get("id"):
        return None, "not CloudEvents 1.0"
    if ev.get("type") not in TYPES or ev["type"] != f"zc.pbx.extension.{parts[4]}":
        return None, "type does not match subject"
    if ev.get("tenantid") != parts[1] or not UUID_RE.match(parts[1]):
        return None, "tenantid does not match subject"
    ext = str((ev.get("data") or {}).get("extension", ""))
    if not EXT_RE.match(ext):
        return None, "bad data.extension"
    return ev, None


async def on_ivr(m):
    """ivr-studio events (flow published/deleted, shared schedule, recording or IVR number changed) -> resync."""
    parts = m.subject.split(".")
    try:
        ev = json.loads(m.data)
    except ValueError:
        ev = None
    await m.ack()
    if (ev and len(parts) == 5 and parts[2] == "ivr" and ev.get("tenantid") == parts[1] and UUID_RE.match(parts[1])
            and parts[3] in ("flow", "schedule", "prompt", "number")):
        log.info("event zc.%s.ivr.%s.%s", parts[1], parts[3], parts[4])
        return "resync"
    return None


async def on_trunk_did(m):
    """trunk/DID/dialling configuration events -> resync (ack now: the periodic resync covers a failed apply);
    trunk.status (pbx-control) -> sip_trunk_status row. Returns "resync", "status" or None."""
    parts = m.subject.split(".")
    try:
        ev = json.loads(m.data)
    except ValueError:
        ev = None
    ok = (ev and len(parts) == 5 and parts[0] == "zc" and parts[2] == "pbx" and ev.get("specversion") == "1.0"
          and ev.get("tenantid") == parts[1] and UUID_RE.match(parts[1])
          and ev.get("type") == f"zc.pbx.{parts[3]}.{parts[4]}")
    if not ok:
        log.warning("rejecting message on %s", m.subject)
        await m.term()
        return None
    if parts[3] == "trunk" and parts[4] == "status":
        d = ev.get("data") or {}
        if UUID_RE.match(str(d.get("trunk_id", ""))) and d.get("state") in TRUNK_STATES:
            try:
                await asyncio.get_running_loop().run_in_executor(
                    None, write_trunk_status, parts[1], d["trunk_id"], d["state"], d.get("last_error"))
            except Exception as e:  # noqa: BLE001
                log.error("trunk status write failed: %s", e)
        await m.ack()
        return "status"
    if parts[4] in ("created", "updated", "deleted"):
        log.info("event %s %s", ev["type"], parts[1])
        await m.ack()
        return "resync"
    await m.ack()
    return None


class Health(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/healthz":
            ok = True
        elif self.path == "/readyz":
            ok = STATE["nats"] and STATE["render_ok"]
        else:
            self.send_error(404)
            return
        body = json.dumps({"status": "ok" if ok else "unavailable"}).encode()
        self.send_response(200 if ok else 503)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def watchdog():
    """Exit (Docker restarts the container) when the event loop stops making progress: the periodic
    resync renders every RESYNC_S, so no render for 5 minutes means the service is stuck."""
    while True:
        time.sleep(15)
        last = STATE["last_render"]
        if last is not None and time.time() - last > max(300, 5 * RESYNC_S):
            log.error("no render for %.0f s: event loop stuck, exiting for a restart", time.time() - last)
            os._exit(1)


async def main():
    threading.Thread(target=watchdog, daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", int(ENV("HEALTH_PORT", "8098"))), Health)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    async def on_disc():
        STATE["nats"] = False
        log.warning("NATS disconnected")

    async def on_reconn():
        STATE["nats"] = True
        log.info("NATS reconnected")

    nc = await nats.connect(servers=[NATS_URL], user=ENV("NATS_APP_USER"), password=ENV("NATS_APP_PASSWORD"),
                            name="pbx-provisioner", max_reconnect_attempts=-1,
                            disconnected_cb=on_disc, reconnected_cb=on_reconn)
    STATE["nats"] = True
    js = nc.jetstream()
    # Only event subjects: zc.*.pbx.cmd.* (e.g. device_check_sync) must stay out of every stream,
    # or JetStream would answer those requests with a PubAck (ADR 0005 §8).
    # telephony owns ZC_PBX: extension, trunk, DID and dialling-rule events (ADR 0004); never pbx.cmd.*
    subjects = ["zc.*.pbx.dialing.*", "zc.*.pbx.did.*", "zc.*.pbx.extension.*", "zc.*.pbx.group.*", "zc.*.pbx.routing.*",
                "zc.*.pbx.trunk.*"]
    try:
        info = await js.stream_info(STREAM)
        if sorted(info.config.subjects or []) != subjects:
            info.config.subjects = subjects
            await js.update_stream(info.config)
            log.info("updated stream %s subjects -> %s", STREAM, subjects)
    except NotFoundError:
        await js.add_stream(StreamConfig(name=STREAM, subjects=subjects, storage=StorageType.FILE,
                                         max_age=7 * 24 * 3600))
        log.info("created stream %s", STREAM)
    sub = await js.pull_subscribe(FILTER, durable=DURABLE, stream=STREAM,
                                  config=ConsumerConfig(ack_policy=AckPolicy.EXPLICIT, ack_wait=30, max_deliver=10))
    log.info("consuming %s as %s", FILTER, DURABLE)
    trig = []
    for i, f in enumerate(TRIGGER_FILTERS):
        trig.append(await js.pull_subscribe(f, durable=f"{TRIGGER_DURABLE}-{i}", stream=STREAM,
                                            config=ConsumerConfig(ack_policy=AckPolicy.EXPLICIT, ack_wait=30, max_deliver=10)))
    log.info("consuming %s (trunks, DIDs, trunk status)", ", ".join(TRIGGER_FILTERS))
    ivr_subs = []

    async def subscribe_ivr():
        # ZC_IVR belongs to ivr-studio: wait for it (the periodic resync covers the gap)
        for i, f in enumerate(IVR_FILTERS):
            ivr_subs.append(await js.pull_subscribe(f, durable=f"{IVR_DURABLE}-{i}", stream=IVR_STREAM,
                                                    config=ConsumerConfig(ack_policy=AckPolicy.EXPLICIT, ack_wait=30, max_deliver=5,
                                                                          deliver_policy=DeliverPolicy.NEW)))
        log.info("consuming %s", ", ".join(IVR_FILTERS))

    while True:  # initial full render (FreeSWITCH may still be starting)
        try:
            await apply()
            break
        except Exception as e:  # noqa: BLE001
            log.warning("initial render/reload failed, retrying: %s", e)
            await asyncio.sleep(3)

    # SIGHUP (sent by deploy/compose/provision.py after seeding) forces an immediate resync.
    force = asyncio.Event()
    asyncio.get_running_loop().add_signal_handler(signal.SIGHUP, force.set)

    # Coalesce subscription changes. The regular full resync covers expiry,
    # unexpected disconnections and any lost transient bus events.
    async def refresh_phones(_msg):
        force.set()

    await nc.subscribe("zc.*.phone.changed", cb=refresh_phones)

    ivr_try = {"at": 0.0}

    def now_ivr_retry():
        if time.monotonic() - ivr_try["at"] < 60:
            return False
        ivr_try["at"] = time.monotonic()
        return True

    pending, deleted = [], []
    first = last = 0.0
    last_resync = time.monotonic()
    while True:
        if force.is_set():
            force.clear()
            last_resync = -RESYNC_S  # resync now (below)
        try:
            # bounded: after a NATS restart a pull request can be lost and fetch would wait forever
            msgs = await asyncio.wait_for(sub.fetch(20, timeout=0.5), 5)
        except (asyncio.TimeoutError, nats.errors.TimeoutError):
            msgs = []
        except Exception as e:  # noqa: BLE001  (disconnected, consumer recreated, ...)
            log.warning("fetch failed (%s); retrying", type(e).__name__)
            await asyncio.sleep(1)
            msgs = []
        if not ivr_subs and now_ivr_retry():
            try:
                await subscribe_ivr()
            except Exception as e:  # noqa: BLE001
                ivr_subs.clear()
                log.info("IVR events not available yet (%s)", type(e).__name__)
        for isub in ivr_subs:
            try:
                imsgs = await asyncio.wait_for(isub.fetch(20, timeout=0.05), 5)
            except (asyncio.TimeoutError, nats.errors.TimeoutError):
                imsgs = []
            except Exception as e:  # noqa: BLE001
                log.warning("IVR fetch failed (%s)", type(e).__name__)
                imsgs = []
            for m in imsgs:
                if await on_ivr(m) == "resync":
                    force.set()
        for tsub in trig:
            try:
                tmsgs = await asyncio.wait_for(tsub.fetch(20, timeout=0.05), 5)
            except (asyncio.TimeoutError, nats.errors.TimeoutError):
                tmsgs = []
            except Exception as e:  # noqa: BLE001
                log.warning("trunk/DID fetch failed (%s)", type(e).__name__)
                tmsgs = []
            for m in tmsgs:
                kind = await on_trunk_did(m)
                if kind == "resync":
                    force.set()
        now = time.monotonic()
        for m in msgs:
            ev, reason = validate(m)
            if ev is None:
                log.warning("rejecting message on %s: %s", m.subject, reason)
                await m.term()
                continue
            log.info("event %s %s ext %s", ev["type"], ev["tenantid"], ev["data"]["extension"])
            if not pending:
                first = now
            pending.append(m)
            last = now
            if ev["type"].endswith(".deleted"):
                deleted.append((ev["tenantid"], ev["data"]["extension"]))
        if pending and (now - last >= DEBOUNCE_S or now - first >= MAX_DELAY_S):
            try:
                await apply(deleted)
                for m in pending:
                    await m.ack()
            except Exception as e:  # noqa: BLE001
                STATE["render_ok"] = False
                log.error("apply failed, will redeliver: %s", e)
                for m in pending:
                    await m.nak(delay=2)
            pending, deleted = [], []
            last_resync = now
        elif now - last_resync >= RESYNC_S:
            try:
                await apply()
            except Exception as e:  # noqa: BLE001
                STATE["render_ok"] = False
                log.error("resync failed: %s", e)
            last_resync = now


if __name__ == "__main__":
    asyncio.run(main())
