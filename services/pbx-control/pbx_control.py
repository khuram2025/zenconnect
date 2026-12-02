#!/usr/bin/env python3
"""pbx-control: FreeSWITCH event socket <-> NATS (ADR 0003, ADR 0004).

Events out (JetStream stream ZC_CALL, CloudEvents 1.0, id = UUIDv7 = Nats-Msg-Id, correlationid = call_id):
  zc.<tid>.call.started | call.answered | call.ended   one set per tenant A-leg (= one cdrs row)
  zc.<tid>.call.bridged | call.bridge_failed           outcome of call.cmd.bridge (ACD agent legs)

Commands in (NATS request/reply, queue group "pbx-control"). Request bodies are CloudEvents envelopes
(ADR 0003/0005; a bare JSON object is accepted too); replies are plain JSON {"ok": true, ...} or
{"ok": false, "code": ..., "message": ...}. The subject tenant must equal the envelope tenantid and own
the call/extension (else tenant_mismatch):
  zc.<tid>.call.cmd.bridge         {call_id, contact_id, queue_id, attempt, target:{type:"extension", value},
                                    ring_timeout_seconds, caller_id_name}   idempotent on (call_id, contact_id, attempt);
                                    a new bridge for a call cancels any agent leg still ringing for it
  zc.<tid>.call.cmd.cancel_bridge  {call_id, contact_id, attempt}          drop the ringing agent leg, caller stays on hold
  zc.<tid>.call.cmd.transfer       {call_id, contact_id, attempt, target:{type: extension|voicemail|ivr|hangup, value}}
  zc.<tid>.call.cmd.originate      {from_extension, to_number, origin:{connector, record_id}, ring_timeout_seconds?, caller_id_number?}
  zc.<tid>.pbx.cmd.device_check_sync {extension, sip_domain, event}
Streams never capture command subjects (ZC_CALL = zc.*.call.*), so the reply always comes from here.

Queue entry: tenant numbers 8000-8099 answer, hold on music and fire CUSTOM zc::queue; pbx-control
requests zc.<tid>.queue.cmd.enqueue {call_id, queue_number, caller_number, caller_name} (2 s).
No secrets in any payload. GET /healthz, /readyz on 127.0.0.1:HEALTH_PORT.
"""
import asyncio
import json
import logging
import os
import re
import threading
import time
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import nats
from nats.js.api import StorageType, StreamConfig
from nats.js.errors import NotFoundError

log = logging.getLogger("pbx-control")
logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")
ENV = os.environ.get
STREAM = "ZC_CALL"
SOURCE = "service/pbx-control"
STATE = {"nats": False, "esl": False, "published": 0}
ESL_EVENTS = ("CHANNEL_CREATE CHANNEL_EXECUTE CHANNEL_PROGRESS CHANNEL_PROGRESS_MEDIA CHANNEL_ANSWER CHANNEL_BRIDGE "
              "CHANNEL_HANGUP_COMPLETE BACKGROUND_JOB CUSTOM zc::queue")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
EXT_RE = re.compile(r"^[0-9]{3,6}$")
QUEUE_RE = re.compile(r"^80[0-9]{2}$")
TOKEN_RE = re.compile(r"^[A-Za-z0-9_.:@-]{1,64}$")
NUMBER_RE = re.compile(r"^\+?[0-9]{2,20}$")
CHECK_SYNC_EVENTS = {"check-sync", "check-sync;reboot=false", "check-sync;reboot=true", "resync"}
ENQUEUE_TIMEOUT = float(ENV("ENQUEUE_TIMEOUT_S", "2"))
DIRECTORY = Path(ENV("ZEN_DIR", "/zen")) / "directory"
CAUSES = {  # FreeSWITCH hangup cause -> bridge/originate failure code
    "NO_ANSWER": "no_answer", "NO_USER_RESPONSE": "no_answer", "ALLOTTED_TIMEOUT": "timeout",
    "RECOVERY_ON_TIMER_EXPIRE": "timeout", "USER_BUSY": "busy", "CALL_REJECTED": "rejected",
    "USER_NOT_REGISTERED": "unregistered", "SUBSCRIBER_ABSENT": "unregistered", "ORIGINATOR_CANCEL": "call_gone",
}


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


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


def tenant_of(e):
    return e.get("variable_zc_tenant_id") or e.get("variable_zen_tenant_id")


# ----------------------------------------------------------------------------- ESL
class Esl:
    """One event-socket connection: events in, api/bgapi/sendevent out (replies are serialised)."""

    def __init__(self, on_event):
        self.on_event = on_event
        self.reader = self.writer = None
        self.replies = asyncio.Queue()
        self.lock = asyncio.Lock()
        self.jobs = {}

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
            self.writer.write(f"{cmd}\n\n".encode())
            await self.writer.drain()
            return await asyncio.wait_for(self.replies.get(), timeout)

    async def api(self, cmd):
        _, body = await self.command(f"api {cmd}")
        return body.strip()

    async def bgapi(self, cmd):
        loop = asyncio.get_running_loop()
        h, _ = await self.command(f"bgapi {cmd}")
        fut = loop.create_future()
        self.jobs[h.get("Job-UUID")] = fut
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
                        await self.replies.put((h, body))
                    elif ct == "text/disconnect-notice":
                        raise ConnectionError("ESL disconnect notice")
            except Exception as ex:  # noqa: BLE001
                STATE["esl"] = False
                log.warning("ESL connection problem (%s); retrying in 3 s", ex)
                await asyncio.sleep(3)


# ----------------------------------------------------------------------------- service
class Call:
    def __init__(self, tid, direction, origin=None):
        self.tid, self.direction, self.origin = tid, direction, origin
        self.extensions = []
        self.answered_by = None
        self.started = self.answered = False
        self.lock = asyncio.Lock()

    def add_ext(self, ext):
        if ext and EXT_RE.match(ext) and ext not in self.extensions:
            self.extensions.append(ext)


class Control:
    def __init__(self, nc, js):
        self.nc, self.js = nc, js
        self.esl = Esl(self.on_event)
        self.calls = {}          # A-leg uuid -> Call
        self.bridges = {}        # (call_id, contact_id) -> reply (idempotency)
        self.agent_legs = {}     # agent leg uuid -> dict
        self.orig_wait = {}      # originated leg uuid -> Future(ringing bool)
        self.tenants = {}        # tenant id -> sip domain (from the generated FreeSWITCH directory)
        self.pending_sync = {}   # (ext, domain) -> event string (deferred check-sync)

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

    def domain(self, tid):
        return self.tenants.get(tid) or self.load_tenants().get(tid)

    # --- publishing
    async def publish(self, tid, kind, data, correlation):
        eid = uuid7()
        env = {"specversion": "1.0", "id": eid, "type": f"zc.call.{kind}", "source": SOURCE, "time": now_iso(),
               "tenantid": tid, "correlationid": correlation, "subject": f"call/{correlation}",
               "datacontenttype": "application/json", "dataschema": f"zc.call.{kind}/v1", "data": data}
        await self.js.publish(f"zc.{tid}.call.{kind}", json.dumps(env, separators=(",", ":")).encode(),
                              headers={"Nats-Msg-Id": eid})
        STATE["published"] += 1
        log.info("published zc.%s.call.%s %s", tid, kind, correlation)

    def common(self, e, call):
        d = {
            "call_id": e.get("Unique-ID"),
            "sip_call_id": e.get("variable_sip_call_id"),
            "direction": call.direction,
            "caller_id_number": e.get("Caller-Caller-ID-Number"),
            "caller_id_name": e.get("Caller-Caller-ID-Name"),
            "destination_number": e.get("Caller-Destination-Number"),
            "extensions": list(call.extensions),
        }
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
        tid = tenant_of(e)
        if not tid or not e.get("Channel-Name", "").startswith("sofia/internal/"):
            return None
        if e.get("variable_zc_originate") == "true":
            origin = None
            if e.get("variable_zc_origin_connector"):
                origin = {"connector": e["variable_zc_origin_connector"],
                          "record_id": e.get("variable_zc_origin_record_id")}
            call = Call(tid, "outbound", origin)
            call.add_ext(e.get("variable_zc_from_extension"))
        elif e.get("Call-Direction") == "inbound":
            call = Call(tid, "internal")  # no trunks yet: every inbound A-leg comes from a tenant extension
            call.add_ext(e.get("variable_sip_from_user"))
        else:
            return None
        self.calls[u] = call
        return call

    async def on_event(self, e):
        name = e.get("Event-Name")
        u = e.get("Unique-ID")
        if u in self.agent_legs:
            asyncio.create_task(self.on_agent_leg(e, name))
            return
        if u in self.orig_wait and name in ("CHANNEL_PROGRESS", "CHANNEL_PROGRESS_MEDIA", "CHANNEL_ANSWER",
                                             "CHANNEL_HANGUP_COMPLETE"):
            fut = self.orig_wait.pop(u)
            if not fut.done():
                fut.set_result(name != "CHANNEL_HANGUP_COMPLETE")
        if name == "CUSTOM" and e.get("Event-Subclass") == "zc::queue":
            asyncio.create_task(self.on_queue(e))
            return
        if name == "CHANNEL_BRIDGE":
            for leg in (e.get("Bridge-A-Unique-ID"), e.get("Bridge-B-Unique-ID")):
                call = self.calls.get(leg)
                if call:
                    other = e.get("Other-Leg-Destination-Number")
                    call.add_ext(other)
                    if call.answered_by is None and call.direction == "internal" and other and EXT_RE.match(other):
                        call.answered_by = other
            return
        call = self.a_leg(e)
        if call is None:
            return
        asyncio.create_task(self.on_a_leg(e, name, u, call))

    async def on_a_leg(self, e, name, u, call):
        async with call.lock:
            try:
                if not call.started and name in ("CHANNEL_CREATE", "CHANNEL_EXECUTE", "CHANNEL_ANSWER",
                                                 "CHANNEL_HANGUP_COMPLETE"):
                    if call.direction == "internal" and name == "CHANNEL_CREATE":
                        return  # wait until the tenant context has routed it (tenant vars set)
                    call.started = True
                    d = self.common(e, call)
                    d["started_at"] = ts(e.get("Caller-Channel-Created-Time"))
                    await self.publish(call.tid, "started", d, u)
                if not call.answered and (name == "CHANNEL_ANSWER" or (
                        name == "CHANNEL_HANGUP_COMPLETE" and as_int(e.get("Caller-Channel-Answered-Time")) > 0)):
                    call.answered = True
                    if name == "CHANNEL_ANSWER":
                        await asyncio.sleep(0.4)  # let CHANNEL_BRIDGE tell us which extension answered
                    if call.direction == "outbound":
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
                    await self.publish(call.tid, "ended", d, u)
                    self.calls.pop(u, None)
            except Exception as ex:  # noqa: BLE001
                log.error("call event %s failed: %s", name, ex)

    async def on_agent_leg(self, e, name):
        leg = self.agent_legs.get(e["Unique-ID"])
        if not leg:
            return
        try:
            if name in ("CHANNEL_PROGRESS", "CHANNEL_PROGRESS_MEDIA"):
                if not leg["ringing"].done():
                    leg["ringing"].set_result(True)
            elif name == "CHANNEL_ANSWER":
                leg["answered"] = True
                if not leg["ringing"].done():
                    leg["ringing"].set_result(True)
                out = await self.esl.api(f"uuid_bridge {e['Unique-ID']} {leg['call_id']}")
                if out.startswith("+OK"):
                    call = self.calls.get(leg["call_id"])
                    if call:
                        call.add_ext(leg["extension"])
                    await self.publish(leg["tid"], "bridged", {
                        "call_id": leg["call_id"], "contact_id": leg["contact_id"], "queue_id": leg["queue_id"],
                        "extension": leg["extension"], "agent_leg_id": e["Unique-ID"],
                        "ring_seconds": round(time.monotonic() - leg["t0"], 1)}, leg["call_id"])
                else:
                    await self.esl.api(f"uuid_kill {e['Unique-ID']}")
                    await self.bridge_failed(leg, "call_gone")
            elif name == "CHANNEL_HANGUP_COMPLETE":
                self.agent_legs.pop(e["Unique-ID"], None)
                if not leg.get("answered"):
                    if not leg["ringing"].done():
                        leg["ringing"].set_result(False)
                    if not leg.get("cancelled"):  # cancelled by the ACD (cancel_bridge / re-offer): not a failure
                        await self.bridge_failed(leg, CAUSES.get(e.get("Hangup-Cause", ""), "rejected"))
        except Exception as ex:  # noqa: BLE001
            log.error("agent leg event failed: %s", ex)

    async def bridge_failed(self, leg, cause):
        if leg.get("failed"):
            return
        leg["failed"], leg["cause"] = True, cause
        await self.publish(leg["tid"], "bridge_failed", {
            "call_id": leg["call_id"], "contact_id": leg["contact_id"], "queue_id": leg["queue_id"],
            "extension": leg["extension"], "cause": cause}, leg["call_id"])

    async def on_queue(self, e):
        tid, call_id = tenant_of(e), e.get("Unique-ID")
        if not tid or not call_id:
            return
        dom = self.domain(tid)
        req = {"call_id": call_id, "queue_number": e.get("variable_zc_queue"),
               "caller_number": e.get("Caller-Caller-ID-Number"), "caller_name": e.get("Caller-Caller-ID-Name")}
        envelope = {"specversion": "1.0", "id": uuid7(), "type": "zc.queue.cmd.enqueue", "source": SOURCE,
                    "time": now_iso(), "tenantid": tid, "correlationid": call_id, "subject": f"call/{call_id}",
                    "datacontenttype": "application/json", "dataschema": "zc.queue.cmd.enqueue/v1", "data": req}
        try:
            msg = await self.nc.request(f"zc.{tid}.queue.cmd.enqueue", json.dumps(envelope).encode(),
                                        timeout=ENQUEUE_TIMEOUT)
            rep = json.loads(msg.data)
        except Exception:  # noqa: BLE001  (timeout, no responders, bad JSON)
            rep = None
        try:
            if rep and rep.get("ok"):
                for key, var in (("contact_id", "zc_contact_id"), ("queue_id", "zc_queue_id")):
                    if rep.get(key) and TOKEN_RE.match(str(rep[key])):
                        await self.esl.api(f"uuid_setvar {call_id} {var} {rep[key]}")
                log.info("queued %s in %s", call_id, req["queue_number"])
                return
            fallback = (rep or {}).get("fallback")
            if fallback:
                res = await self.transfer(tid, call_id, fallback)
                log.info("enqueue refused, fallback %s -> %s", fallback.get("type"), res.get("code", "ok"))
            else:
                await self.esl.api(f"uuid_transfer {call_id} zc_queue_unavailable XML {dom}")
                log.info("no ACD for %s (%s): queue unavailable", call_id, "no reply" if rep is None else "refused")
        except Exception as ex:  # noqa: BLE001
            log.error("queue handling failed: %s", ex)

    # --- commands
    async def check_call(self, tid, call_id):
        if not isinstance(call_id, str) or not UUID_RE.match(call_id):
            return {"ok": False, "code": "invalid", "message": "call_id must be a UUID"}
        owner = await self.esl.api(f"uuid_getvar {call_id} zc_tenant_id")
        if not owner or owner.startswith("-ERR") or owner == "_undef_":
            return {"ok": False, "code": "call_gone", "message": "no such call"}
        if owner != tid:
            return {"ok": False, "code": "tenant_mismatch", "message": "call belongs to another tenant"}
        return None

    async def transfer(self, tid, call_id, target):
        err = await self.check_call(tid, call_id)
        if err:
            return err
        t, v, dom = (target or {}).get("type"), str((target or {}).get("value", "")), self.domain(tid)
        if t == "hangup":
            out = await self.esl.api(f"uuid_kill {call_id} NORMAL_CLEARING")
        elif t == "extension" and EXT_RE.match(v):
            out = await self.esl.api(f"uuid_transfer {call_id} {v} XML {dom}")
        elif t == "voicemail" and EXT_RE.match(v):
            out = await self.esl.api(f"uuid_transfer {call_id} *99{v} XML {dom}")
        elif t == "queue" and QUEUE_RE.match(v):
            out = await self.esl.api(f"uuid_transfer {call_id} {v} XML {dom}")
        elif t == "ivr":
            return {"ok": False, "code": "invalid", "message": "ivr targets are not available until the IVR runtime lands"}
        else:
            return {"ok": False, "code": "invalid", "message": "unsupported target"}
        await self.cancel_agent_legs(call_id)
        return {"ok": True} if out.startswith("+OK") else {"ok": False, "code": "call_gone", "message": out[:120]}

    async def cancel_agent_legs(self, call_id, contact_id=None, attempt=None):
        """Hang up agent legs still ringing for this call (optionally only one offer). Returns count."""
        n = 0
        for leg_id, leg in list(self.agent_legs.items()):
            if leg["call_id"] != call_id or leg.get("answered"):
                continue
            if contact_id is not None and leg["contact_id"] != contact_id:
                continue
            if attempt is not None and leg["attempt"] != attempt:
                continue
            leg["cancelled"] = True
            await self.esl.api(f"uuid_kill {leg_id} ORIGINATOR_CANCEL")
            n += 1
        return n

    async def cancel_bridge(self, tid, req):
        call_id = req.get("call_id")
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
        self.agent_legs[agent] = leg
        for k, var in (("contact_id", "zc_contact_id"), ("queue_id", "zc_queue_id")):
            if req.get(k):
                await self.esl.api(f"uuid_setvar {call_id} {var} {req[k]}")
        cid = await self.esl.api(f"uuid_getvar {call_id} caller_id_number")
        cname = re.sub(r"[^A-Za-z0-9 _.\[\]@+-]", "", str(req.get("caller_id_name") or ""))[:48]
        vars_ = (f"origination_uuid={agent},originate_timeout={ring},ignore_early_media=true,hangup_after_bridge=true,"
                 f"zc_tenant_id={tid},"
                 f"zc_contact_id={contact_id or ''},zc_queue_id={req.get('queue_id') or ''},"
                 f"origination_caller_id_number={cid if NUMBER_RE.match(cid or '') else 'queue'}"
                 + (f",origination_caller_id_name='{cname}'" if cname else ""))
        job = await self.esl.bgapi(f"originate {{{vars_}}}user/{ext}@{dom} &park()")
        done, _ = await asyncio.wait({leg["ringing"], job}, timeout=5, return_when=asyncio.FIRST_COMPLETED)
        if leg["ringing"].done() and leg["ringing"].result():
            reply = {"ok": True}
        elif job in done and not job.result().startswith("+OK"):
            self.agent_legs.pop(agent, None)
            code = CAUSES.get(job.result().replace("-ERR", "").strip(), "rejected")
            await self.bridge_failed(leg, code)
            reply = {"ok": False, "code": code, "message": "agent leg failed"}
        elif leg.get("failed"):
            reply = {"ok": False, "code": leg.get("cause", "rejected"), "message": "agent leg failed"}
        else:
            reply = {"ok": True}
        return reply

    async def originate(self, tid, req):
        fr, to = str(req.get("from_extension", "")), str(req.get("to_number", ""))
        dom = self.domain(tid)
        if not dom:
            return {"ok": False, "code": "invalid", "message": "unknown tenant"}
        if not EXT_RE.match(fr) or await self.esl.api(f"user_exists id {fr} {dom}") != "true":
            return {"ok": False, "code": "unknown_extension", "message": "from_extension is not an extension of this tenant"}
        if not EXT_RE.match(to) or await self.esl.api(f"user_exists id {to} {dom}") != "true":
            return {"ok": False, "code": "no_route", "message": "only internal extensions can be dialled (no trunks yet)"}
        origin = req.get("origin") or {}
        conn, rec = str(origin.get("connector", "")), str(origin.get("record_id", ""))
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
        vars_ = (f"origination_uuid={x},originate_timeout={ring},ignore_early_media=true,zc_tenant_id={tid},"
                 f"zen_tenant_id={tid},zc_originate=true,zc_from_extension={fr},"
                 f"zc_origin_connector={conn},zc_origin_record_id={rec},origination_caller_id_number={cid},"
                 f"origination_caller_id_name={cid}")
        job = await self.esl.bgapi(f"originate {{{vars_}}}user/{fr}@{dom} {to} XML {dom}")
        done, _ = await asyncio.wait({fut, job}, timeout=5, return_when=asyncio.FIRST_COMPLETED)
        if fut.done() and fut.result():
            return {"ok": True, "call_id": x}
        if job in done and not job.result().startswith("+OK"):
            self.orig_wait.pop(x, None)
            return {"ok": False, "code": CAUSES.get(job.result().replace("-ERR", "").strip(), "rejected"),
                    "message": "could not ring from_extension"}
        return {"ok": True, "call_id": x}

    async def busy(self, ext, dom):
        out = await self.esl.api("show channels as json")
        try:
            rows = json.loads(out).get("rows") or []
        except ValueError:
            return False
        me = f"{ext}@{dom}"
        return any(r.get("presence_id") == me or (r.get("cid_num") == ext and r.get("context") == dom)
                   or me in (r.get("name") or "") for r in rows)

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
            elif (area, action) == ("call", "transfer"):
                reply = await self.transfer(tid, req.get("call_id"), req.get("target"))
            elif (area, action) == ("call", "originate"):
                reply = await self.originate(tid, req)
            elif (area, action) == ("pbx", "device_check_sync"):
                reply = await self.device_check_sync(tid, req)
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
    for subj in ("zc.*.call.cmd.*", "zc.*.pbx.cmd.device_check_sync"):
        await nc.subscribe(subj, queue="pbx-control", cb=ctl.on_command)
    log.info("serving call.cmd.bridge|transfer|originate and pbx.cmd.device_check_sync")
    await ctl.esl.run()


if __name__ == "__main__":
    asyncio.run(main())
