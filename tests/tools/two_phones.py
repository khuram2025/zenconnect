#!/usr/bin/env python3
"""Calls to an extension with several registered phones: one row in cdrs, written by the FreeSWITCH we ship
(mod_cdr_pg_csv).

  two_phones.py agent-first   call.cmd.callback and call.cmd.originate to two phones: one row, for the phone that answered
  two_phones.py queue         a queue call offered to an agent with three phones (call.cmd.bridge with target and with
                              targets): one row, on the caller's leg, and none that PostgreSQL has to refuse. While
                              pbx_control.py lacks process_cdr=false on the agent legs it is first measured as it is,
                              then with that added in the running container only.
  two_phones.py kept          what becomes of a row PostgreSQL refuses: is it kept on FreeSWITCH's disk, does anything load
                              it later or remove it. Restarts FreeSWITCH and creates its container again.

Runs against the compose stack: SIP phones of this process register through the edge (1001 several times, 1003 as the
customer), commands go over NATS, rows are read from PostgreSQL. Needs nats-py (tests/.venv). The queue part stops the
ACD and answers for it.
Env: IP, DOMAIN, TID, CREDS (sip-credentials.json), COMPOSE (docker-compose.yml), POSTGRES_USER, POSTGRES_DB,
NATS_APP_USER, NATS_APP_PASSWORD; RACES (calls per kind that both phones really answered, default 20).
Prints a line per check; the last line is {"passed": n, "failed": [...]}."""
import asyncio
import collections
import datetime
import hashlib
import json
import os
import re
import sys
import uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from zc_nats import connect, envelope

IP, DOM, TID = os.environ["IP"], os.environ["DOMAIN"], os.environ["TID"]
EDGE = (IP, 5060)
RACES = int(os.environ.get("RACES", "20"))
AGENT, CUSTOMER = "1001", "1003"
KINDS = ("callback", "originate")
with open(os.environ["CREDS"]) as f:
    PASSWORDS = {e: v["password"] for e, v in json.load(f)[DOM].items()}
passed, failed = [], []


def digest(status, text, ext, method, uri):
    """The Authorization header for a 401/407 reply."""
    def md5(v):
        return hashlib.md5(v.encode()).hexdigest()
    p = dict(re.findall(r'(\w+)="?([^",\r\n]+)"?', re.search(r"(?im)^(?:WWW|Proxy)-Authenticate: *Digest (.*)$", text).group(1)))
    cn, qop = uuid.uuid4().hex[:12], "qop" in p
    ha1, ha2 = md5(f"{ext}:{p['realm']}:{PASSWORDS[ext]}"), md5(f"{method}:{uri}")
    resp = md5(f"{ha1}:{p['nonce']}:00000001:{cn}:auth:{ha2}" if qop else f"{ha1}:{p['nonce']}:{ha2}")
    return (f'{"Authorization" if status == 401 else "Proxy-Authorization"}: Digest username="{ext}", realm="{p["realm"]}", '
            f'nonce="{p["nonce"]}", uri="{uri}", response="{resp}", algorithm=MD5'
            + (f', qop=auth, nc=00000001, cnonce="{cn}"' if qop else ""))


def values(lines, name):
    return [x.split(":", 1)[1].strip() for x in lines if re.match(rf"(?i){name} *:", x)]


def check(name, ok, detail=None):
    (passed if ok else failed).append(name)
    print(("ok   " if ok else "FAIL ") + name + ("" if ok or detail is None else f"  {detail}"), flush=True)


async def run(*argv):
    p = await asyncio.create_subprocess_exec(*argv, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
                                             stderr=asyncio.subprocess.DEVNULL)
    return (await p.communicate())[0].decode()


def compose(*argv):
    return run("docker", "compose", "-f", os.environ["COMPOSE"], *argv)


def fs(cmd):
    return compose("exec", "-T", "freeswitch", "fs_cli", "-x", cmd)


async def sql(q):
    out = await compose("exec", "-T", "postgres", "psql", "-U", os.environ["POSTGRES_USER"], "-d", os.environ["POSTGRES_DB"],
                        "-qtAX", "-c", q)
    return out.strip()


async def rows(since):
    """cdrs rows written after row id `since`, all of this tenant."""
    out = await sql("SELECT coalesce(json_agg(json_build_object('id', id, 'uuid', call_uuid, 'sip', sip_call_id, 'cause', hangup_cause, 'billsec', billsec, "
                    f"'answered', answer_stamp IS NOT NULL) ORDER BY id), '[]') FROM cdrs WHERE id > {since} AND tenant_id = '{TID}'")
    return json.loads(out)


async def last_id():
    return int(await sql("SELECT coalesce(max(id), 0) FROM cdrs"))


async def refused(since):
    """Rows FreeSWITCH tried to write and PostgreSQL refused (such as a leg without a tenant), from its log."""
    log = await compose("logs", "--no-color", "--no-log-prefix", "--since", since, "postgres")
    out = []
    for names, vals in re.findall(r"STATEMENT: +INSERT INTO cdrs \(([^)]*)\) VALUES \((.*?)\);", log):
        r = dict(zip(names.split(","), (v.strip("'") for v in vals.split(","))))
        out.append({"sip": r["sip_call_id"], "cause": r["hangup_cause"], "billsec": int(r["billsec"])})
    return out


async def channels():
    try:
        return int(json.loads(await fs("show channels as json")).get("row_count") or 0)
    except ValueError:
        return -1


class Phone(asyncio.DatagramProtocol):
    """A small SIP phone over UDP. Calls: Call-ID -> {st: ringing|up|over|cancelled|declined, answered: 200 was sent}."""

    def __init__(self, ext, port, answer=None):
        self.ext, self.port, self.answer = ext, port, answer
        self.calls, self.reg, self.cseq, self.registered = {}, str(uuid.uuid4()), 0, asyncio.Event()
        self.out = None  # the call this phone made: {id, st: calling|up|over, ...}

    async def start(self):
        self.tr, _ = await asyncio.get_running_loop().create_datagram_endpoint(lambda: self, local_addr=(IP, self.port))
        self.register()
        await asyncio.wait_for(self.registered.wait(), 10)
        return self

    def via(self):
        return f"Via: SIP/2.0/UDP {IP}:{self.port};branch=z9hG4bK{uuid.uuid4().hex}"

    def register(self, auth=""):
        self.cseq += 1
        me = f"<sip:{self.ext}@{DOM}>"
        lines = [f"REGISTER sip:{DOM} SIP/2.0", self.via(), "Max-Forwards: 70", f"From: {me};tag={self.reg[:8]}", f"To: {me}",
                 f"Call-ID: {self.reg}", f"CSeq: {self.cseq} REGISTER", f"Contact: <sip:{self.ext}@{IP}:{self.port}>;expires=1800",
                 "Expires: 1800", *([auth] if auth else []), "Content-Length: 0", "", ""]
        self.tr.sendto("\r\n".join(lines).encode(), EDGE)

    def on_register_reply(self, status, text):
        if status == 200:
            self.registered.set()
        elif status in (401, 407) and self.cseq < 4:
            self.register(digest(status, text, self.ext, "REGISTER", f"sip:{DOM}"))

    def reply(self, m, status, reason, body=""):
        keep = [x for x in m["lines"] if re.match(r"(?i)(via|from|call-id|cseq|record-route) *:", x)]
        to = next(x for x in m["lines"] if re.match(r"(?i)to *:", x))
        if status > 100 and ";tag=" not in to:
            to += f";tag={m['tag']}"
        out = [f"SIP/2.0 {status} {reason}", *keep, to, f"Contact: <sip:{self.ext}@{IP}:{self.port}>"]
        if body:
            out.append("Content-Type: application/sdp")
        self.tr.sendto(("\r\n".join([*out, f"Content-Length: {len(body)}", "", ""]) + body).encode(), m["addr"])

    def datagram_received(self, data, addr):
        text = data.decode(errors="replace")
        lines = text.split("\r\n\r\n")[0].split("\r\n")
        cseq = next((x for x in lines if x.lower().startswith("cseq")), "")
        if lines[0].startswith("SIP/2.0"):
            if "REGISTER" in cseq:
                self.on_register_reply(int(lines[0].split()[1]), text)
            elif "INVITE" in cseq:
                self.on_dial_reply(int(lines[0].split()[1]), lines, text)
            return
        cid = next(x for x in lines if x.lower().startswith("call-id")).split(":", 1)[1].strip()
        method = lines[0].split()[0]
        m = {"lines": lines[1:], "addr": addr, "tag": f"{self.port}{cid[:8]}"}
        call = self.calls.get(cid)
        if method == "INVITE":
            if call:
                return  # sent again
            self.calls[cid] = {"st": "ringing", "m": m, "answered": False}
            self.reply(m, 180, "Ringing")
            if self.answer is not None:
                asyncio.get_running_loop().call_later(self.answer, self.pick)
        elif method == "CANCEL":
            self.reply(m, 200, "OK")
            if call and call["st"] == "ringing":
                call["st"] = "cancelled"
                self.reply(call["m"], 487, "Request Terminated")
        elif method == "BYE":
            self.reply(m, 200, "OK")
            if call:
                call["st"] = "over"
            elif self.out and self.out["id"] == cid:
                self.out["st"] = "over"
        elif method != "ACK":
            self.reply(m, 200, "OK")

    def pick(self):
        for c in self.calls.values():
            if c["st"] == "ringing":
                c.update(st="up", answered=True)
                self.reply(c["m"], 200, "OK", f"v=0\r\no=- 1 1 IN IP4 {IP}\r\ns=-\r\nc=IN IP4 {IP}\r\nt=0 0\r\n"
                                              f"m=audio {self.port + 1000} RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n")

    def decline(self):
        for c in self.calls.values():
            if c["st"] == "ringing":
                c["st"] = "declined"
                self.reply(c["m"], 486, "Busy Here")

    def hangup(self):
        for cid, c in self.calls.items():
            if c["st"] == "up":
                c["st"] = "over"
                h = c["m"]["lines"]
                uri = re.search(r"<([^>]+)>", values(h, "contact")[0]).group(1)
                out = [f"BYE {uri} SIP/2.0", self.via(), "Max-Forwards: 70", *(f"Route: {r}" for r in values(h, "record-route")),
                       f"From: {values(h, 'to')[0]};tag={c['m']['tag']}", f"To: {values(h, 'from')[0]}", f"Call-ID: {cid}", "CSeq: 1 BYE",
                       "Content-Length: 0", "", ""]
                self.tr.sendto("\r\n".join(out).encode(), EDGE)

    def dial(self, number):
        self.out = {"id": str(uuid.uuid4()), "st": "calling", "uri": f"sip:{number}@{DOM}", "cseq": 0, "tag": uuid.uuid4().hex[:8]}
        self.invite()

    def invite(self, auth=None):
        o = self.out
        o["cseq"] += 1
        o["via"] = self.via()
        sdp = (f"v=0\r\no=- 1 1 IN IP4 {IP}\r\ns=-\r\nc=IN IP4 {IP}\r\nt=0 0\r\nm=audio {self.port + 1000} RTP/AVP 8 0\r\n"
               "a=rtpmap:8 PCMA/8000\r\na=rtpmap:0 PCMU/8000\r\n")
        self.request("INVITE", o["uri"], o["via"], f"<{o['uri']}>", [f"Contact: <sip:{self.ext}@{IP}:{self.port}>",
                     "Content-Type: application/sdp", *([auth] if auth else [])], sdp)

    def request(self, method, uri, via, to, more=(), body="", cseq=None):
        o = self.out
        self.tr.sendto(("\r\n".join([f"{method} {uri} SIP/2.0", via, "Max-Forwards: 70", f"From: <sip:{self.ext}@{DOM}>;tag={o['tag']}",
                                     f"To: {to}", f"Call-ID: {o['id']}", f"CSeq: {cseq or o['cseq']} {method}", *more,
                                     f"Content-Length: {len(body)}", "", ""]) + body).encode(), EDGE)

    def on_dial_reply(self, status, lines, text):
        o = self.out
        if not o or values(lines, "call-id") != [o["id"]] or status < 200 or values(lines, "cseq")[0].split()[0] != str(o["cseq"]):
            return
        o["to"] = values(lines, "to")[0]
        if status >= 300:
            self.request("ACK", o["uri"], o["via"], o["to"])
            if status == 407 and o["cseq"] == 1:
                self.invite(digest(status, text, self.ext, "INVITE", o["uri"]))
            else:
                o["st"] = "over"
            return
        o["target"] = re.search(r"<([^>]+)>", values(lines, "contact")[0]).group(1)
        o["route"] = [f"Route: {r}" for r in reversed([x.strip() for v in values(lines, "record-route") for x in v.split(",")])]
        self.request("ACK", o["target"], self.via(), o["to"], o["route"])
        if o["st"] == "calling":
            o["st"] = "up"

    def end_dialled(self):
        o = self.out
        if o and o["st"] == "up":
            o["st"] = "over"
            self.request("BYE", o["target"], self.via(), o["to"], o["route"], cseq=o["cseq"] + 1)

    def n(self, st):
        return sum(c["st"] == st for c in self.calls.values())


class Lab:
    async def start(self, phones):
        for ext in (AGENT, CUSTOMER):
            await fs(f"sofia profile internal flush_inbound_reg {ext}@{DOM}")
        await asyncio.sleep(1)
        self.phones = [await Phone(AGENT, 27010 + 2 * i).start() for i in range(phones)]
        self.a, self.b = self.phones[:2]
        self.cust = await Phone(CUSTOMER, 27020, answer=0.2).start()
        await asyncio.sleep(1)
        self.events = []
        self.nc = await connect()

        async def on_event(msg):
            kind = msg.subject.split(".call.", 1)[1]
            if not kind.startswith("cmd."):
                self.events.append((kind, json.loads(msg.data).get("data") or {}))
        await self.nc.subscribe(f"zc.{TID}.call.>", cb=on_event)
        self.first = self.mark = await last_id()
        self.since = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        self.expected = 0
        n = (await fs(f"sofia_contact */{AGENT}@{DOM}")).count("sofia/")
        check(f"{phones} phones are registered on one extension", n == phones, n)

    async def cmd(self, action, data, timeout=10):
        subject = f"zc.{TID}.call.cmd.{action}"
        return json.loads((await self.nc.request(subject, json.dumps(envelope(subject, data)).encode(), timeout=timeout)).data)

    async def ring(self, kind, seconds=15):
        """Starts an agent-first call and waits until both phones ring."""
        self.events.clear()
        for p in (*self.phones, self.cust):
            p.calls.clear()
        self.contact = str(uuid.uuid4())
        if kind == "callback":
            r = await self.cmd("callback", {"contact_id": self.contact, "queue_id": str(uuid.uuid4()), "attempt": 1, "number": CUSTOMER,
                                            "ring_timeout_seconds": seconds, "target": {"type": "extension", "value": AGENT}})
        else:
            r = await self.cmd("originate", {"from_extension": AGENT, "to_number": CUSTOMER, "ring_timeout_seconds": seconds})
        if not (r.get("ok") and await self.wait(lambda: all(p.n("ringing") for p in self.phones), 5)):
            raise RuntimeError(f"{kind}: the two phones did not ring: {r}")

    async def wait(self, fn, seconds):
        for _ in range(int(seconds / 0.01)):
            if fn():
                return True
            await asyncio.sleep(0.01)
        return bool(fn())

    async def idle(self):
        """No channel is left (a few seconds are allowed for hangups to finish)."""
        for _ in range(20):
            if await channels() == 0:
                return True
            await asyncio.sleep(0.25)
        return False

    async def new_rows(self):
        await asyncio.sleep(0.5)
        r = await rows(self.mark)
        if r:
            self.mark = r[-1]["id"]
        return r

    async def files(self, when):
        """The files FreeSWITCH keeps refused rows in, name -> lines; prints sizes only, the rows have phone numbers."""
        out = await compose("exec", "-T", "freeswitch", "sh", "-c",
                            "find / -xdev -type f \\( -name '*cdr-spool*' -o -path '*/cdr-pg-csv/*' \\) 2>/dev/null | sort "
                            "| while read -r f; do echo \"$f $(wc -l < \"$f\") $(wc -c < \"$f\")\"; done")
        got = [x.split() for x in out.splitlines()]
        print(f"     kept on disk {when}: {'; '.join(f'{n} {k} lines {b} bytes' for n, k, b in got) or 'no file'}"
              f" | stored in cdrs since the start: {len(await rows(self.first))}", flush=True)
        return {n: int(k) for n, k, _ in got}

    async def finish(self, events=True):
        """The call is up with one phone and the customer; the customer hangs up. Returns (as expected, details)."""
        talking = await self.wait(lambda: self.cust.n("up") == 1 and sum(p.n("up") for p in self.phones) == 1, 5)
        await asyncio.sleep(0.4)
        up = [cid for p in self.phones for cid, c in p.calls.items() if c["st"] == "up"]
        ringing = sum(p.n("ringing") for p in self.phones)
        self.cust.hangup()
        idle = await self.idle()
        if not idle:
            await fs("hupall")
        r = await self.new_rows()
        self.expected += 1
        ids = {k: [d.get("call_id") for e, d in self.events if e == k] for k in ("started", "answered", "ended")}
        ok = (talking and idle and len(up) == 1 and not ringing and len(self.cust.calls) == 1
              and len(r) == 1 and r[0]["sip"] == up[0] and r[0]["answered"]
              and (not events or all(v == [r[0]["uuid"]] for v in ids.values())))
        return ok, {"talking": talking, "idle": idle, "up": up, "ringing": ringing, "customer_calls": len(self.cust.calls), "rows": r, "events": ids}

    async def back(self):
        """Waits until pbx-control answers again after a restart."""
        for _ in range(60):
            try:
                if (await self.cmd("callback", {}, timeout=1)).get("code"):  # refused as invalid
                    break
            except Exception:  # noqa: BLE001 - not back yet
                await asyncio.sleep(1)
        await asyncio.sleep(3)

    async def one_answers(self):
        for kind in KINDS:
            for i, p in enumerate(self.phones):
                await self.ring(kind)
                p.pick()
                ok, d = await self.finish()
                check(f"{kind}: phone {i + 1} answers: one row, for that phone, and the events name it", ok, d)

    async def both_answer(self):
        gaps = (0, 0, 0.0005, 0.001, 0.002, 0.005, 0.01, 0.02)
        for kind in KINDS:
            per_call, both, bad = collections.Counter(), 0, []
            i = -1
            while both < RACES and i < 3 * RACES:  # in some calls the second phone is cancelled before its answer
                i += 1
                await self.ring(kind)
                first, second = self.phones if i % 2 else self.phones[::-1]
                first.pick()
                if gaps[i % 8]:
                    await asyncio.sleep(gaps[i % 8])
                second.pick()
                ok, d = await self.finish()
                both += all(any(c["answered"] for c in p.calls.values()) for p in self.phones)
                per_call[len(d["rows"])] += 1
                if not ok:
                    bad.append({"run": i, "gap_ms": gaps[i % 8] * 1000, **d})
            print(f"     {kind}: both phones answered in {both} of {i + 1} calls; rows per call {dict(per_call)}", flush=True)
            check(f"{kind}: {both} times both phones answer together: always one row, for the phone that got the call",
                  not bad and both >= RACES, bad[:3])

    async def cancelled(self):
        cancel = lambda: self.cmd("cancel_bridge", {"contact_id": self.contact, "attempt": 1})
        await self.ring("callback")
        c = await cancel()
        idle, r = await self.idle(), await self.new_rows()
        check("callback cancelled while ringing: both phones stop, no row", idle and c.get("cancelled") == 1 and not r
              and not self.cust.calls, {"reply": c, "idle": idle, "rows": r})
        # The console cannot cancel a click-to-call while several phones ring (its call id is not known yet): the
        # person declines it on the phones or lets it ring out.
        await self.ring("originate")
        for p in self.phones:
            p.decline()
        idle, r = await self.idle(), await self.new_rows()
        check("originate declined on both phones: no row", idle and not r and not self.cust.calls, {"idle": idle, "rows": r})
        for kind in KINDS:
            await self.ring(kind, 5)
            await asyncio.sleep(5.5)
            idle, r = await self.idle(), await self.new_rows()
            check(f"{kind}: nobody answers: no row", idle and not r and not self.cust.calls, {"idle": idle, "rows": r})

    async def cancelled_at_answer(self):
        seen, bad = collections.Counter(), []
        for i, d in enumerate((-0.01, -0.005, -0.003, -0.002, -0.001, 0, 0, 0.001, 0.002, 0.003, 0.005, 0.01, 0.02, 0.03, 0.05, 0.08, 0.1, 0.15, 0.2, 0.3)):
            await self.ring("callback")
            cancel = lambda: asyncio.create_task(self.cmd("cancel_bridge", {"contact_id": self.contact, "attempt": 1}))
            t = None
            if d < 0:
                t = cancel()
                await asyncio.sleep(-d)
            self.phones[i % 2].pick()
            if i % 3 == 0:
                self.phones[(i + 1) % 2].pick()
            if d >= 0:
                await asyncio.sleep(d)
                t = cancel()
            c = await t
            await asyncio.sleep(0.5)
            self.cust.hangup()
            idle, r = await self.idle(), await self.new_rows()
            if not idle:
                await fs("hupall")
            answered = {cid for p in self.phones for cid, x in p.calls.items() if x["answered"]}
            reached = len(self.cust.calls)
            seen[f"cancelled={c.get('cancelled')} customer_rang={reached} rows={len(r)} {','.join(x['cause'] or '' for x in r)}"] += 1
            if not (idle and len(r) <= 1 and all(x["sip"] in answered for x in r) and (len(r) == 1 or not reached)):
                bad.append({"at_ms": d * 1000, "idle": idle, "rows": r, "reached": reached, "reply": c})
            self.expected += len(r)
        for k, v in sorted(seen.items()):
            print(f"     {v:2d} x {k}", flush=True)
        check("callback cancelled in the moment of the answer, 20 times: everything stops, never a second row", not bad, bad[:3])

        bad, seen = [], collections.Counter()
        for i, d in enumerate((-0.02, -0.005, -0.001, 0, 0, 0.001, 0.005, 0.02)):
            await self.ring("originate")
            first, second = self.phones if i % 2 else self.phones[::-1]
            first.pick() if d >= 0 else second.decline()
            await asyncio.sleep(abs(d))
            second.decline() if d >= 0 else first.pick()
            ok, x = await self.finish()
            seen[len(x["rows"])] += 1
            if not ok:
                bad.append({"at_ms": d * 1000, **x})
        check("originate: one phone declines in the moment the other answers, 8 times: one row", not bad, bad[:3])

        bad, seen = [], collections.Counter()
        for i, d in enumerate((-0.3, -0.15, -0.08, -0.04, 0, 0.04, 0.08, 0.15)):
            kind = KINDS[i % 2]
            await self.ring(kind, 5)
            await asyncio.sleep(4.95 + d)
            for p in self.phones:
                p.pick()
            await asyncio.sleep(1)
            self.cust.hangup()
            idle, r = await self.idle(), await self.new_rows()
            if not idle:
                await fs("hupall")
            reached = len(self.cust.calls)
            seen[f"customer_rang={reached} rows={len(r)}"] += 1
            if not (idle and len(r) <= 1 and (len(r) == 1 or not reached)):
                bad.append({"kind": kind, "at_ms": d * 1000, "idle": idle, "rows": r, "reached": reached})
            self.expected += len(r)
        print(f"     answered as the ring time ran out: {dict(seen)}", flush=True)
        check("both phones answer in the moment the ring time runs out, 8 times: never a second row", not bad, bad[:3])

    async def without_pbx_control(self):
        for kind in KINDS:
            for both in (False, True):
                await self.ring(kind, 60)
                try:
                    await compose("kill", "pbx-control")
                    state = (await compose("ps", "-a", "--format", "{{.State}}", "pbx-control")).strip()
                    self.a.pick()
                    if both:
                        self.b.pick()
                    ok, d = await self.finish(events=False)
                finally:
                    await compose("start", "pbx-control")
                check(f"{kind}: pbx-control stopped before {'both phones answer' if both else 'the answer'}: connected, one row",
                      ok and state not in ("running", ""), {"pbx-control": state, **d})
                await self.back()

    async def old_way(self):
        """For comparison, not a check: the command used before 95df7ca, which this test must be able to tell apart."""
        seen = collections.Counter()
        for i in range(10):
            for p in (*self.phones, self.cust):
                p.calls.clear()
            v = (f"process_cdr=false,execute_on_answer='set process_cdr=true',originate_timeout=15,ignore_early_media=true,"
                 f"zc_tenant_id={TID},zen_tenant_id={TID}")
            await fs(f"bgapi originate {{{v}}}user/{AGENT}@{DOM} {CUSTOMER} XML {DOM}")
            if not await self.wait(lambda: all(p.n("ringing") for p in self.phones), 5):
                break
            for p in self.phones if i % 2 else self.phones[::-1]:
                p.pick()
            await self.wait(lambda: self.cust.n("up") == 1, 5)
            await asyncio.sleep(0.4)
            up = {cid for p in self.phones for cid, c in p.calls.items() if c["st"] == "up"}
            self.cust.hangup()
            if not await self.idle():
                await fs("hupall")
            r = await self.new_rows()
            self.expected += len(r)
            seen[f"rows={len(r)} right_phone={sum(x['sip'] in up for x in r)}"] += 1
        print(f"     before 95df7ca, both phones answering together: {dict(seen)}", flush=True)


class QueueLab(Lab):
    """A caller in a queue is offered to an agent with three phones. This process answers for the ACD."""
    QUEUE = "8000"

    async def start(self, phones):
        await compose("stop", "acd")
        await super().start(phones)
        self.enqueued, self.refused = asyncio.Queue(), 0

        async def on_enqueue(msg):
            d = json.loads(msg.data).get("data") or {}
            rep = {"ok": True, "contact_id": str(uuid.uuid4()), "queue_id": str(uuid.uuid4()), "position": 1}
            await msg.respond(json.dumps(rep).encode())
            self.enqueued.put_nowait({"call_id": d.get("call_id"), "contact_id": rep["contact_id"], "queue_id": rep["queue_id"]})
        await self.nc.subscribe(f"zc.{TID}.queue.cmd.enqueue", cb=on_enqueue)

    async def offer(self, group, seconds=15):
        self.events.clear()
        for p in self.phones:
            p.calls.clear()
        self.cust.dial(self.QUEUE)
        self.q = await asyncio.wait_for(self.enqueued.get(), 10)
        target = {"type": "extension", "value": AGENT}
        r = await self.cmd("bridge", {**self.q, "attempt": 1, "ring_timeout_seconds": seconds,
                                      **({"targets": [{**target, "attempt": 1}]} if group else {"target": target})})
        if not (r.get("ok") and await self.wait(lambda: all(p.n("ringing") for p in self.phones), 5)):
            raise RuntimeError(f"the {len(self.phones)} phones did not ring: {r}")

    def describe(self, r):
        """Whose leg each row is."""
        owner = {cid: f"phone {i + 1}" + (" (got the call)" if cid in self.up else "") for i, p in enumerate(self.phones) for cid in p.calls}
        owner[self.cust.out["id"]] = "caller"
        return tuple(sorted(f"{owner.get(x['sip'], 'unknown leg')} {x['cause']} {'0 s' if not x['billsec'] else 'talked'}" for x in r))

    async def end(self):
        self.up = {cid for p in self.phones for cid, c in p.calls.items() if c["st"] == "up"}
        self.cust.end_dialled()
        idle = await self.idle()
        if not idle:
            await fs("hupall")
        r = await self.new_rows()
        self.expected += len(r)
        no = await refused(self.since)
        self.no, self.refused = no[self.refused:], len(no)
        return idle, r

    async def measure(self, label, must):
        """Runs the cases; must: one row, on the caller's leg, is required."""
        cases = [(f"phone {i + 1} answers", (i,)) for i in range(3)] + [("all three answer together", (0, 1, 2))] * 6 + [("nobody answers", ())]
        for group in (False, True):
            way, seen, bad, connected = "ring all" if group else "one agent", collections.defaultdict(collections.Counter), [], 0
            for name, who in cases:
                await self.offer(group)
                for i in who:
                    self.phones[i].pick()
                if who:
                    talking = await self.wait(lambda: any(e == "bridged" for e, _ in self.events) and sum(p.n("up") for p in self.phones) == 1, 5)
                    await asyncio.sleep(1.2)
                    connected += talking
                else:
                    talking = True
                    await asyncio.sleep(0.5)
                idle, r = await self.end()
                rows_, no = self.describe(r), self.describe(self.no)
                seen[name][rows_, no] += 1
                if no or not (talking and idle and len(r) == 1 and r[0]["uuid"] == self.q["call_id"] and rows_[0].startswith("caller")):
                    bad.append({"case": name, "talking": talking, "idle": idle, "rows": rows_, "refused": no})
            for name, c in seen.items():
                for (rows_, no), k in c.items():
                    print(f"     {label}, {way}, {name}: {k} x {len(rows_)} row(s): {'; '.join(rows_) or 'none'}"
                          f" | refused by PostgreSQL {len(no)}: {'; '.join(no) or 'none'}", flush=True)
            if must:
                check(f"queue, {way}, {label}: every call one row, on the caller's leg, and no other row is tried", not bad, bad[:3])
            else:
                check(f"queue, {way}, {label}: the calls connect", connected == len(cases) - 1, bad[:3])

    async def rows_per_call(self):
        old, new = "zc_agent_offer={agent},", "zc_agent_offer={agent},process_cdr=false,"
        code = await compose("exec", "-T", "pbx-control", "cat", "/app/pbx_control.py")
        if code.count(new) == 2:
            return await self.measure("as shipped", True)
        await self.files("before")
        await self.measure("as shipped", False)
        await self.files("after the calls as shipped")
        try:
            await compose("exec", "-T", "-u", "root", "pbx-control", "sed", "-i", f"s/{old}/{new}/", "/app/pbx_control.py")
            code = await compose("exec", "-T", "pbx-control", "cat", "/app/pbx_control.py")
            check("process_cdr=false is added to both queue commands, in the test container only", code.count(new) == 2, code.count(new))
            await compose("restart", "pbx-control")
            await self.back()
            await self.measure("with process_cdr=false", True)
            await self.files("after the calls with process_cdr=false")
        finally:
            await compose("up", "-d", "--no-deps", "--force-recreate", "pbx-control")


class KeptLab(Lab):
    async def call(self, tenant):
        """A call that nobody answers; one row is tried per phone."""
        v = f"originate_timeout=2,ignore_early_media=true{f',zen_tenant_id={TID}' if tenant else ''}"
        await fs(f"originate {{{v}}}user/{AGENT}@{DOM} &park()")
        await self.idle()
        await asyncio.sleep(1)

    async def up(self):
        for _ in range(60):
            if "RUNNING" in await fs("sofia status"):
                return await asyncio.sleep(5)
            await asyncio.sleep(1)
        raise RuntimeError("FreeSWITCH did not come back")

    async def kept(self):
        before = await self.files("before")
        await self.call(tenant=False)
        no_tenant = await self.files("after a call without a tenant (2 rows refused)")
        await sql("REVOKE INSERT ON cdrs FROM zen_cdr")
        try:
            await self.call(tenant=True)
        finally:
            await sql("GRANT INSERT ON cdrs TO zen_cdr")
        denied = await self.files("after a good call while the table took no rows (2 more refused)")
        n = len(await refused(self.since))
        check("PostgreSQL refused the four rows", n == 4, n)
        print(f"     kept: without a tenant {sum(no_tenant.values()) - sum(before.values())}, while refused {sum(denied.values()) - sum(no_tenant.values())}")
        await self.call(tenant=True)
        await self.files("after the next good call (2 rows stored if nothing old is loaded)")
        await fs("fsctl send_sighup")
        await asyncio.sleep(3)
        await self.files("after a log rotation")
        await asyncio.sleep(60)
        await self.files("a minute later")
        await compose("restart", "freeswitch")
        await self.up()
        await self.files("after a restart of FreeSWITCH")
        await compose("up", "-d", "--no-deps", "--force-recreate", "freeswitch")
        await self.up()
        await self.files("after creating its container again (as an update does)")
        self.expected = len(await rows(self.first))


async def main(which):
    lab = {"queue": QueueLab, "kept": KeptLab}.get(which, Lab)()
    await lab.start(3 if which == "queue" else 2)
    parts = {"queue": lambda: (lab.rows_per_call,), "kept": lambda: (lab.kept,)}.get(which, lambda: (
        lab.one_answers, lab.both_answer, lab.cancelled, lab.cancelled_at_answer, lab.without_pbx_control, lab.old_way))()
    for part in parts:
        print(f"-- {part.__name__}", flush=True)
        try:
            await part()
        except Exception as e:  # noqa: BLE001 - the other parts still say something
            check(f"{part.__name__} ran to its end", False, f"{type(e).__name__}: {e}")
            await fs("hupall")
            await lab.idle()
            lab.mark = await last_id()
    await asyncio.sleep(3)
    total = len(await rows(lab.first))
    check("no row was added later", total == lab.expected, f"{total} rows, {lab.expected} expected")
    if which == "agent-first":
        no = await refused(lab.since)
        check("PostgreSQL refused no row", not no, no[:3])
    await lab.nc.close()
    for ext in (AGENT, CUSTOMER):  # the checks that run next must not ring these phones
        await fs(f"sofia profile internal flush_inbound_reg {ext}@{DOM}")
    if which == "queue":
        await compose("start", "acd")
    print(json.dumps({"passed": len(passed), "failed": failed}))


asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "agent-first"))
