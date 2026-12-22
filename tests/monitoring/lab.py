"""Supervisor listen, whisper and barge against a real FreeSWITCH, with synthetic tones instead of people.

Runs the real pbx-control code (services/pbx-control) against a throwaway FreeSWITCH that uses freeswitch.xml from
this folder. The "phones" are a second SIP profile of the same FreeSWITCH: each answers, plays its own steady tone and
records only what it HEARS, so the recordings prove who heard whom in every mode:

  customer 400 Hz, agent 700 Hz, supervisor 1300 Hz

No NATS, no database, no outside network. See README.md for how to start FreeSWITCH.
  python lab.py --rec <folder that FreeSWITCH sees as /lab/rec> [--supervisor 2001|2002|2004] [--outbound]
"""
import argparse
import asyncio
import json
import math
import os
import re
import sys
import tempfile
import time
import uuid
import wave
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument("--agent", default="1001", help="1001: G.711 phone, 1003: Opus phone, 1004: two phones, one answers (queue call only)")
ap.add_argument("--rec", required=True)
ap.add_argument("--outbound", action="store_true", help="the agent calls the customer, instead of a queue call")
ap.add_argument("--supervisor", default="2001", help="2001: G.711 phone, 2002: Opus phone (browser), 2004: two phones, one answers")
A = ap.parse_args()
REC = Path(A.rec)
os.environ.update(ZEN_DIR=tempfile.mkdtemp(prefix="zc-lab-"), FS_ESL_PORT="18021", FS_ESL_PASSWORD="lab", FS_RECORDINGS_DIR="/lab/rec/calls",
                  SIP_IP="127.0.0.1")
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "services" / "pbx-control"))
import pbx_control as pc  # noqa: E402

TID = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"
TONES = {"customer": 400, "agent": 700, "supervisor": 1300}
NOTICE = 880
SUP = A.supervisor


class Nats:
    def __init__(self):
        self.events = []

    async def publish(self, subject, body, **_):
        self.events.append((time.time(), subject, json.loads(body)))


def level(samples, rate, freq):
    """Goertzel level of one tone, 0..1 of full scale."""
    k = 2 * math.cos(2 * math.pi * freq / rate)
    a = b = 0.0
    for x in samples:
        a, b = x + k * a - b, a
    return math.sqrt(max(0.0, a * a + b * b - k * a * b)) * 2 / max(1, len(samples)) / 32768


def heard(path, start, end, channel=0):
    """The tones in [start, end) seconds of a recording: {name: level}, and the share of silent 20 ms frames."""
    with wave.open(str(path)) as w:
        rate, ch = w.getframerate(), w.getnchannels()
        w.setpos(min(w.getnframes(), int(start * rate)))
        raw = memoryview(w.readframes(int((end - start) * rate))).cast("h")
    s = list(raw[channel::ch])
    n = rate // 50
    quiet = sum(max(map(abs, s[i:i + n]), default=0) < 60 for i in range(0, len(s), n)) / max(1, len(s) // n)
    return {k: round(level(s, rate, f), 3) for k, f in TONES.items()}, round(quiet, 2)


async def main():
    nats = Nats()
    ctl = pc.Control(nats, nats)
    ctl.tenants = {TID: "acme.test"}
    ctl.domain = lambda tid: "acme.test" if tid == TID else None
    ctl.is_user = lambda dom, ext: ext in ("1001", "1002", "1003", "1004", "2001", "2002", "2004")
    marks, answered = [], {}
    offered = set()  # every phone of the agent that was rung
    on_event = ctl.on_event

    async def spy(e):
        if e.get("Event-Name") == "CHANNEL_ANSWER" and re.match("sofia/(opus)?phones/", e.get("Channel-Name") or ""):
            answered.setdefault({"8000": "customer", "9000": "1001"}.get(e.get("Caller-Destination-Number"), e.get("Caller-Destination-Number")), time.time())
        await on_event(e)
        offered.update(ctl.agent_legs)
    ctl.esl.on_event = spy
    asyncio.create_task(ctl.esl.run())
    while not pc.STATE["esl"]:
        await asyncio.sleep(0.1)
    api = ctl.esl.api
    ok = True

    def check(cond, text):
        nonlocal ok
        ok &= bool(cond)
        print(("PASS " if cond else "FAIL ") + text)

    async def phase(name, seconds=3.0):
        t = time.time()
        await asyncio.sleep(seconds)
        marks.append((name, t, time.time()))

    await api("hupall")
    await asyncio.sleep(0.5)
    for f in REC.glob("**/*.wav"):
        f.unlink()
    if A.outbound:
        await ctl.esl.bgapi("originate {origination_caller_id_number=1001}sofia/phones/9000@127.0.0.1:15070 1001 XML phones")
        await asyncio.sleep(1.5)
        call = next(u for u in ctl.calls)
        check("1001" in await ctl.call_parties(TID, call), "agent called the customer")
    else:
        await ctl.esl.bgapi("originate sofia/phones/8000@127.0.0.1:15070 customer XML phones")
        await asyncio.sleep(1.5)
        call = next(u for u in ctl.calls)
        rep = await ctl.bridge(TID, {"call_id": call, "contact_id": "k1", "queue_id": "q1", "attempt": 1, "target": {"type": "extension", "value": A.agent}})
        check(rep.get("ok"), f"agent is on the call ({rep})")
    await asyncio.sleep(2 if A.agent == "1004" else 1)
    if not A.outbound:
        check(len(offered) == (2 if A.agent == "1004" else 1), f"phones of the agent that rang: {len(offered)}")
        agent_leg = next(iter(ctl.agent_legs))
        check(list(ctl.agent_legs) == [ctl.agent_legs[agent_leg].get("winner")] and A.agent in await api(f"uuid_getvar {agent_leg} channel_name")
              and "ring" not in await api(f"uuid_getvar {agent_leg} channel_name"), "only the phone that answered is left")
    else:
        agent_leg = call
    rec = await ctl.recording(TID, {"call_id": call, "action": "start"})
    rec_at = time.time()
    check(rec.get("ok"), "the call is recorded")
    mid = str(uuid.uuid4())
    req = {"monitor_id": mid, "call_id": call, "agent_extension": A.agent, "supervisor_extension": SUP, "notify_agent": True}
    check((await ctl.monitors.start(TID, {**req, "agent_extension": "1002", "mode": "listen"}))["code"] == "agent_left", "an agent who is not on the call is refused")
    rep = await ctl.monitors.start(TID, {**req, "mode": "listen"})
    check(rep.get("ok"), f"listen started ({rep})")
    await asyncio.sleep(1.5)
    await phase("listen")
    for mode in ("whisper", "barge", "listen"):
        rep = await ctl.monitors.start(TID, {**req, "mode": mode})
        check(rep.get("ok") and rep["mode"] == mode, f"{mode}: mode changed")
        await asyncio.sleep(0.7)
        await phase(mode + ("2" if mode == "listen" else ""))
    # a key pressed on the supervisor's phone must not change the mode
    leg = ctl.monitors.live[mid]["leg"]
    await api(f"uuid_recv_dtmf {leg} 3")
    await asyncio.sleep(0.5)
    await phase("key")
    await ctl.pci(TID, {"call_id": call}, True)
    await asyncio.sleep(0.7)
    check((await ctl.monitors.start(TID, {**req, "mode": "barge"}))["code"] == "payment", "no mode change during a payment")
    await phase("payment")
    await ctl.pci(TID, {"call_id": call}, False)
    await asyncio.sleep(0.7)
    await phase("resumed")
    # a restart of pbx-control finds the session again
    ctl.monitors = pc.monitor.Monitors(ctl)
    found = (await ctl.monitors.list(TID, {}))["monitors"]
    check([m["monitor_id"] for m in found] == [mid] and found[0]["state"] == "active", f"found again after a restart ({found})")
    await ctl.monitors.stop(TID, {"monitor_id": mid})
    await asyncio.sleep(0.5)
    check(await ctl.alive(call) and not await ctl.alive(leg), "stopped: the supervisor is off, the customer's call goes on")
    await phase("after", 2)
    # second session: the agent leaves, the supervisor is off the call too
    (REC / f"{SUP}.wav").rename(REC / "first.wav")
    mid2 = str(uuid.uuid4())
    await ctl.monitors.start(TID, {**req, "monitor_id": mid2, "mode": "listen"})
    await asyncio.sleep(1.5)
    leg2 = ctl.monitors.live[mid2]["leg"]
    # the event socket is lost and comes back: the session goes on, and one that ended meanwhile is closed
    ctl.esl.on_connect = lambda: ctl.monitors.connected()
    ctl.esl.writer.close()
    await asyncio.sleep(4.5)
    check(pc.STATE["esl"] and ctl.monitors.sockets == 1 and list(ctl.monitors.live) == [mid2] and await ctl.alive(leg2), "the session outlives a lost event socket")
    await api(f"uuid_kill {agent_leg}")
    await asyncio.sleep(1)
    check(not await ctl.alive(leg2) and mid2 not in ctl.monitors.live, "the agent left: the supervisor is off the call")
    ends = [e["data"].get("reason") for _, s, e in nats.events if s.endswith("monitor.leg") and e["data"]["state"] == "ended"]
    check(ends == ["stopped", "call_ended"], f"ends reported ({ends})")
    check(not any("monitor" in json.dumps(e["data"]) for _, s, e in nats.events if ".call." in s), "no call.* event mentions the supervisor")
    await api("hupall")
    await asyncio.sleep(1)

    # who heard whom: middle of each phase
    ON, OFF = 0.02, 0.004
    want = {  # customer hears, agent hears, supervisor hears
        "listen": ({"agent"}, {"customer"}, {"customer", "agent"}),
        "whisper": ({"agent"}, {"customer", "supervisor"}, {"customer", "agent"}),
        "barge": ({"agent", "supervisor"}, {"customer", "supervisor"}, {"customer", "agent"}),
        "listen2": ({"agent"}, {"customer"}, {"customer", "agent"}),
        "key": ({"agent"}, {"customer"}, {"customer", "agent"}),
        "payment": ({"agent"}, {"customer"}, set()),
        "resumed": ({"agent"}, {"customer"}, {"customer", "agent"}),
        "after": ({"agent"}, {"customer"}, None),
    }
    cust_at = answered.get("customer") or next(t for t, s, e in nats.events if s.endswith("call.answered"))
    files = [("customer", REC / "customer.wav", cust_at, 0), ("agent", REC / f"{A.agent}.wav", answered.get(A.agent, rec_at), 0)]
    first = next(t for t, s, e in nats.events if s.endswith("monitor.leg") and e["data"]["state"] == "active")
    files.append(("supervisor", REC / "first.wav", first, 0))  # kept before the second session overwrote it
    recorded = next((REC / "calls").rglob("*.wav"))
    for who, f, t0, ch in files:
        for name, a, b in marks:
            exp = want[name][("customer", "agent", "supervisor").index(who)]
            if exp is None or (who == "supervisor" and name == "after"):
                continue
            got, quiet = heard(f, a - t0 + 0.6, b - t0 - 0.4, ch)
            on = {k for k, v in got.items() if v > ON}
            clean = all(v < OFF for k, v in got.items() if k not in exp)
            gaps = quiet < 0.05 or not exp
            check(on == exp and clean and gaps, f"{name}: {who} hears {sorted(exp) or 'nothing'}  {got} silent frames {quiet}")
    for name, a, b in marks:
        left, _ = heard(recorded, a - rec_at + 0.6, b - rec_at - 0.4, 0)
        right, _ = heard(recorded, a - rec_at + 0.6, b - rec_at - 0.4, 1)
        cust_side, agent_side = {"customer"}, {"agent", "supervisor"} if name == "barge" else {"agent"}
        if name == "payment":  # masked
            cust_side = agent_side = set()
        if A.outbound:
            left, right = right, left
        got = {k for k, v in left.items() if v > ON}, {k for k, v in right.items() if v > ON}
        check(got == (cust_side, agent_side), f"{name}: call recording has {sorted(got[0])} | {sorted(got[1])}")
    TONES["notice"] = NOTICE
    for who, f, t0, _ in files[:2]:
        t = first - t0
        peak = max(heard(f, t + i / 10, t + i / 10 + 0.1)[0]["notice"] for i in range(-3, 12))
        check((peak > ON) == (who == "agent"), f"the beep at the start is heard by the agent only: {who} {peak}")
    print("OK" if ok else "FAILED")
    return 0 if ok else 1

sys.exit(asyncio.run(main()))
