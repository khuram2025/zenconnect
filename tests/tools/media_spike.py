#!/usr/bin/env python3
"""Media streaming spike / acceptance measurements for services/media-gateway (run on the VM).

One asyncio program plays all parts:
  * a WebSocket "runtime" (sink / echo / tone / clear / mark) on 127.0.0.1:WS_PORT
  * SIP-over-TCP callers to the edge (digest auth) with PCMA RTP, timestamping received energy
  * a NATS client: finds the FreeSWITCH call_id (call.started by sip_call_id) and sends the commands

  media_spike.py --creds secrets/sip-credentials.json --tenant <uuid> [--tests listen,bidi,load] [--load 10,30]
Prints one JSON object with all measurements. Credentials are read from the 600 file, never printed.
"""
import argparse
import asyncio
import hashlib
import json
import math
import os
import random
import re
import socket
import struct
import subprocess
import time
import uuid
from datetime import datetime, timezone

import nats
import websockets

IP = os.environ.get("SIP_IP", "127.0.0.1")
WS_PORT = 8770
RATE = 16000
FRAME = RATE // 50
TONE_HZ = 1000
ENERGY_ON = 1500  # PCMA RMS above this = tone present


def uuid7():
    ms = time.time_ns() // 1_000_000
    rnd = int.from_bytes(os.urandom(10), "big")
    v = ((ms & ((1 << 48) - 1)) << 80) | (0x7 << 76) | (((rnd >> 62) & 0xFFF) << 64) | (0b10 << 62) | (rnd & ((1 << 62) - 1))
    return str(uuid.UUID(int=v))


def md5(s):
    return hashlib.md5(s.encode()).hexdigest()


# ---------------------------------------------------------------- G.711 A-law
def _alaw_dec(a):
    a ^= 0x55
    sign, exp, man = a & 0x80, (a & 0x70) >> 4, a & 0x0F
    s = (man << 4) + 8 if exp == 0 else ((man << 4) + 0x108) << (exp - 1)
    return s if sign else -s


ALAW_DEC = [_alaw_dec(i) for i in range(256)]


def _lin2alaw(s):
    sign = 0x80 if s >= 0 else 0
    s = min(abs(s), 32767) >> 3
    if s < 32:
        v, exp = s >> 1, 0
    else:
        exp = min(s.bit_length() - 5, 7)
        v = (s >> exp) & 0x0F
    return ((sign | (exp << 4) | v) ^ 0x55) & 0xFF


TONE_8K = bytes(_lin2alaw(int(8000 * math.sin(2 * math.pi * TONE_HZ * i / 8000))) for i in range(160))
SILENCE_8K = bytes([0xD5]) * 160
TONE_16K_LE = struct.pack("<%dh" % FRAME, *[int(8000 * math.sin(2 * math.pi * TONE_HZ * i / RATE)) for i in range(FRAME)])
SILENCE_16K_LE = b"\x00\x00" * FRAME


def rms_alaw(payload):
    xs = [ALAW_DEC[b] for b in payload]
    return math.sqrt(sum(x * x for x in xs) / max(1, len(xs)))


def rms_le(data):
    xs = struct.unpack("<%dh" % (len(data) // 2), data)
    return math.sqrt(sum(x * x for x in xs) / max(1, len(xs)))


# ---------------------------------------------------------------- SIP caller (TCP) + RTP
class Caller:
    def __init__(self, user, domain, password, dest):
        self.user, self.domain, self.pw, self.dest = user, domain, password, dest
        self.call_id = f"{uuid.uuid4().hex}@zc-spike"
        self.tag = uuid.uuid4().hex[:8]
        self.rx = []          # (t, rms) per received RTP packet
        self.tx_plan = []     # list of (t_start, t_end) tone intervals (absolute monotonic) to send
        self.tx_on_log = []   # actual (t, on) transitions sent
        self.running = True

    async def start(self):
        self.r, self.w = await asyncio.open_connection(IP, 5060)
        lip = self.w.get_extra_info("sockname")[0]
        self.lport = self.w.get_extra_info("sockname")[1]
        self.rtp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.rtp.bind((lip, 0))
        self.rtp.setblocking(False)
        self.mport = self.rtp.getsockname()[1]
        self.lip = lip
        sdp = (f"v=0\r\no=t 1 1 IN IP4 {lip}\r\ns=-\r\nc=IN IP4 {lip}\r\nt=0 0\r\nm=audio {self.mport} RTP/AVP 8 101\r\n"
               f"a=rtpmap:8 PCMA/8000\r\na=rtpmap:101 telephone-event/8000\r\na=ptime:20\r\na=sendrecv\r\n")
        self.ruri = f"sip:{self.dest}@{self.domain}"
        head, body = await self.invite(sdp, 1)
        code = int(head.split()[1])
        if code == 407:
            self.send_ack(head, 1)
            chal = re.search(r"(?im)^Proxy-Authenticate:\s*(.+)$", head).group(1)
            p = dict(re.findall(r'(\w+)="?([^",]+)"?', chal))
            ha1 = md5(f"{self.user}:{p['realm']}:{self.pw}")
            cn = os.urandom(8).hex()
            resp = md5(f"{ha1}:{p['nonce']}:00000001:{cn}:auth:{md5('INVITE:' + self.ruri)}")
            auth = (f'Digest username="{self.user}", realm="{p["realm"]}", nonce="{p["nonce"]}", uri="{self.ruri}", '
                    f'response="{resp}", algorithm=MD5, qop=auth, nc=00000001, cnonce="{cn}"')
            head, body = await self.invite(sdp, 2, auth)
            code = int(head.split()[1])
        if code != 200:
            raise RuntimeError(f"call failed {code}")
        self.to = re.search(r"(?im)^To:\s*(.+)$", head).group(1).strip()
        self.contact = re.search(r"<([^>]+)>", re.search(r"(?im)^Contact:\s*(.+)$", head).group(1)).group(1)
        rr = [x.strip() for line in re.findall(r"(?im)^Record-Route:\s*(.+)$", head) for x in line.split(",")]
        self.route = ", ".join(reversed(rr))
        self.remote = (re.search(r"(?m)^c=IN IP4 (\S+)", body).group(1), int(re.search(r"(?m)^m=audio (\d+)", body).group(1)))
        self.indialog("ACK", 2)
        self.t_answer = time.monotonic()
        asyncio.ensure_future(self.rtp_loop())
        asyncio.ensure_future(self.rx_loop())
        asyncio.ensure_future(self.sip_loop())

    async def sip_loop(self):
        """Answer in-dialog requests from the PBX (BYE ends the call)."""
        while self.running:
            try:
                await self.read_msg()
            except asyncio.TimeoutError:
                continue
            except (asyncio.IncompleteReadError, ConnectionError, OSError):
                self.running = False
                break

    async def invite(self, sdp, cseq, auth=None):
        br = "z9hG4bK" + os.urandom(6).hex()
        self.inv_branch = br
        msg = (f"INVITE {self.ruri} SIP/2.0\r\nVia: SIP/2.0/TCP {self.lip}:{self.lport};branch={br};rport\r\n"
               f"Max-Forwards: 70\r\nFrom: <sip:{self.user}@{self.domain}>;tag={self.tag}\r\nTo: <{self.ruri}>\r\n"
               f"Call-ID: {self.call_id}\r\nCSeq: {cseq} INVITE\r\nContact: <sip:{self.user}@{self.lip}:{self.lport};transport=tcp>\r\n"
               + (f"Proxy-Authorization: {auth}\r\n" if auth else "")
               + f"Content-Type: application/sdp\r\nContent-Length: {len(sdp)}\r\n\r\n{sdp}")
        self.w.write(msg.encode())
        while True:
            head, body = await self.read_msg()
            if head.startswith("SIP/2.0") and int(head.split()[1]) >= 200 and f"{cseq} INVITE" in head:
                return head, body

    def send_ack(self, head, cseq):
        to = re.search(r"(?im)^To:\s*(.+)$", head).group(1).strip()
        self.w.write((f"ACK {self.ruri} SIP/2.0\r\nVia: SIP/2.0/TCP {self.lip}:{self.lport};branch={self.inv_branch};rport\r\n"
                      f"Max-Forwards: 70\r\nFrom: <sip:{self.user}@{self.domain}>;tag={self.tag}\r\nTo: {to}\r\n"
                      f"Call-ID: {self.call_id}\r\nCSeq: {cseq} ACK\r\nContent-Length: 0\r\n\r\n").encode())

    def indialog(self, method, cseq):
        br = "z9hG4bK" + os.urandom(6).hex()
        self.w.write((f"{method} {self.contact} SIP/2.0\r\nVia: SIP/2.0/TCP {self.lip}:{self.lport};branch={br};rport\r\n"
                      f"Max-Forwards: 70\r\nRoute: {self.route}\r\nFrom: <sip:{self.user}@{self.domain}>;tag={self.tag}\r\n"
                      f"To: {self.to}\r\nCall-ID: {self.call_id}\r\nCSeq: {cseq} {method}\r\nContent-Length: 0\r\n\r\n").encode())

    async def read_msg(self):
        head = (await asyncio.wait_for(self.r.readuntil(b"\r\n\r\n"), 15)).decode()
        m = re.search(r"(?im)^(?:Content-Length|l):\s*(\d+)", head)
        body = (await self.r.readexactly(int(m.group(1)))).decode() if m and int(m.group(1)) else ""
        head = head.lstrip("\r\n")
        if head.startswith(("BYE", "OPTIONS", "NOTIFY", "INFO")):  # answer in-dialog requests from the PBX
            via = "\r\n".join(re.findall(r"(?im)^Via:.*$", head))
            hdr = lambda k: re.search(rf"(?im)^{k}:.*$", head).group(0)  # noqa: E731
            self.w.write((f"SIP/2.0 200 OK\r\n{via}\r\n{hdr('From')}\r\n{hdr('To')}\r\n{hdr('Call-ID')}\r\n{hdr('CSeq')}\r\n"
                          f"Content-Length: 0\r\n\r\n").encode())
            if head.startswith("BYE"):
                self.running = False
        return head, body

    async def rx_loop(self):
        loop = asyncio.get_running_loop()
        while self.running:
            try:
                data = await asyncio.wait_for(loop.sock_recv(self.rtp, 2048), 1)
            except asyncio.TimeoutError:
                continue
            except OSError:
                break
            if len(data) > 12 and (data[1] & 0x7F) == 8:
                self.rx.append((time.monotonic(), rms_alaw(data[12:])))

    def send_dtmf(self, digit):
        """RFC 2833 event: 3 packets, last one with the end bit (PT 101)."""
        ev = "0123456789*#".index(digit)
        ts_, ssrc, seq = random.getrandbits(32), random.getrandbits(32), random.getrandbits(16)
        for i, (end, dur) in enumerate(((0, 160), (0, 320), (1, 480), (1, 480), (1, 480))):
            pkt = struct.pack("!BBHII", 0x80, 101 | (0x80 if i == 0 else 0), (seq + i) & 0xFFFF, ts_, ssrc) + \
                struct.pack("!BBH", ev, (0x80 if end else 0) | 10, dur)
            self.rtp.sendto(pkt, self.remote)

    def tone_at(self, t):
        return any(a <= t < b for a, b in self.tx_plan)

    async def rtp_loop(self):
        seq, ts_, ssrc = random.getrandbits(16), random.getrandbits(32), random.getrandbits(32)
        nxt = time.monotonic()
        last_on = None
        while self.running:
            now = time.monotonic()
            on = self.tone_at(now)
            if on != last_on:
                self.tx_on_log.append((now, on))
                last_on = on
            pkt = struct.pack("!BBHII", 0x80, 8, seq & 0xFFFF, ts_ & 0xFFFFFFFF, ssrc) + (TONE_8K if on else SILENCE_8K)
            try:
                self.rtp.sendto(pkt, self.remote)
            except OSError:
                pass
            seq += 1
            ts_ += 160
            nxt += 0.02
            await asyncio.sleep(max(0, nxt - time.monotonic()))

    def hangup(self):
        if self.running:
            self.indialog("BYE", 3)
        self.running = False
        # close after the RTP loops have noticed (closing under a pending sock_recv breaks the selector)
        asyncio.get_running_loop().call_later(2.0, self.rtp.close)

    def edges(self, t0=0, t1=1e18):
        """Received tone on/off transitions (t, on) between t0 and t1."""
        out, last = [], None
        for t, e in self.rx:
            if t < t0 or t > t1:
                continue
            on = e > ENERGY_ON
            if on != last:
                out.append((t, on))
                last = on
        return out


# ---------------------------------------------------------------- WebSocket runtime stand-in
class Runtime:
    def __init__(self):
        self.streams = {}   # stream_id -> dict(ws, start, frames[(t,len,rms)], behaviour, marks{name: t_echo}, texts)
        self.behaviour = {}  # stream_id -> callable(ws, st) set by the test before the stream connects
        self.waiters = {}

    async def handler(self, ws):
        st = {"ws": ws, "frames": [], "marks": {}, "texts": [], "auth": ws.request.headers.get("Authorization"), "path": ws.request.path}
        try:
            first = json.loads(await asyncio.wait_for(ws.recv(), 5))
        except Exception:  # noqa: BLE001
            return
        sid = first.get("stream_id")
        st["start"] = first
        self.streams[sid] = st
        fut = self.waiters.pop(sid, None)
        if fut and not fut.done():
            fut.set_result(st)
        task = None
        beh = self.behaviour.get(sid)
        if beh:
            task = asyncio.ensure_future(beh(ws, st))
        try:
            async for msg in ws:
                now = time.monotonic()
                if isinstance(msg, bytes):
                    st["frames"].append((now, len(msg), rms_le(msg)))
                    if st.get("echo"):
                        await ws.send(msg)
                else:
                    m = json.loads(msg)
                    st["texts"].append((now, m))
                    if m.get("type") == "mark":
                        st["marks"][m["name"]] = now
        except Exception:  # noqa: BLE001
            pass
        if task:
            task.cancel()

    def wait_stream(self, sid):
        fut = asyncio.get_running_loop().create_future()
        if sid in self.streams:
            fut.set_result(self.streams[sid])
        else:
            self.waiters[sid] = fut
        return fut


# ---------------------------------------------------------------- helpers
def pct(xs, p):
    xs = sorted(xs)
    return round(xs[min(len(xs) - 1, int(len(xs) * p))], 2) if xs else None


def gaps_ms(ts):
    return [(b - a) * 1000 for a, b in zip(ts, ts[1:])]


async def docker_stats(names):
    """Async, so the callers' RTP and the runtime keep running while docker samples (~2 s)."""
    p = await asyncio.create_subprocess_exec("docker", "stats", "--no-stream", "--format",
                                             "{{.Name}} {{.CPUPerc}} {{.MemUsage}}", *names,
                                             stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    out = (await p.communicate())[0].decode()
    res = {}
    for line in out.splitlines():
        n, cpu, mem = line.split(" ", 2)
        v = mem.split(" / ")[0]
        mib = float(re.sub(r"[^0-9.]", "", v)) * (1024 if v.endswith("GiB") else 1 / 1024 if v.endswith("KiB") else 1)
        res[n] = {"cpu_pct": float(cpu.rstrip("%")), "mem_mib": round(mib, 1)}
    return res


class Spike:
    def __init__(self, args):
        self.a = args
        self.creds = json.load(open(args.creds))
        self.rt = Runtime()
        self.started = {}   # sip_call_id -> call_id

    def pw(self, ext, dom="acme.local"):
        return self.creds[dom][ext]["password"]

    async def setup(self):
        self.nc = await nats.connect(servers=["nats://127.0.0.1:4222"], user=os.environ["NATS_APP_USER"],
                                     password=os.environ["NATS_APP_PASSWORD"], name="media-spike")

        async def on_started(msg):
            d = json.loads(msg.data)["data"]
            if d.get("sip_call_id"):
                self.started[d["sip_call_id"]] = d["call_id"]
        await self.nc.subscribe(f"zc.{self.a.tenant}.call.started", cb=on_started)
        self.ws_server = await websockets.serve(self.rt.handler, "127.0.0.1", WS_PORT, compression=None, max_size=2 ** 20)

    async def cmd(self, action, data, tenant=None):
        tenant = tenant or self.a.tenant
        subj = f"zc.{tenant}.call.cmd.{action}"
        env = {"specversion": "1.0", "id": uuid7(), "type": f"zc.call.cmd.{action}", "source": "service/media-spike",
               "time": datetime.now(timezone.utc).isoformat(), "tenantid": tenant, "data": data}
        m = await self.nc.request(subj, json.dumps(env).encode(), timeout=10)
        return json.loads(m.data)

    async def call(self, ext, dest):
        c = Caller(ext, "acme.local", self.pw(ext), dest)
        await c.start()
        for _ in range(100):
            if c.call_id in self.started:
                c.fs_id = self.started[c.call_id]
                return c
            await asyncio.sleep(0.05)
        raise RuntimeError("no call.started for our call")

    # ---------------- listen
    async def t_listen(self):
        c = await self.call("1000", "9196")             # echo: the call carries the caller's tone both ways
        now = time.monotonic()
        c.tx_plan = [(now + 0.5, now + 6.5)]
        res = await self.cmd("media_stream_start", {"call_id": c.fs_id, "mode": "listen", "legs": "both",
                                                    "sample_rate": RATE, "url": f"ws://127.0.0.1:{WS_PORT}/listen",
                                                    "token": "spike-token"})
        st = await asyncio.wait_for(self.rt.wait_stream(res["stream_id"]), 5)
        await asyncio.sleep(6.5)
        stop = await self.cmd("media_stream_stop", {"stream_id": res["stream_id"]})
        await asyncio.sleep(0.5)
        c.hangup()
        fr = st["frames"]
        g = gaps_ms([t for t, _, _ in fr])
        toned = sum(1 for _, _, e in fr if 3000 < e < 16000)  # tone ~5657 RMS per direction; listen mixes both
        return {"reply": res, "stop": stop, "start_message": st["start"], "auth_header_present": bool(st["auth"]), "ws_path": st["path"],
                "frames": len(fr), "frame_bytes": sorted({n for _, n, _ in fr}), "frames_with_tone": toned, "tone_rms_p50": pct([e for _, _, e in fr], .5),
                "gap_ms": {"p50": pct(g, .5), "p95": pct(g, .95), "p99": pct(g, .99), "max": round(max(g), 2) if g else None},
                "texts": [m for _, m in st["texts"]]}

    # ---------------- mouth-to-ear baseline (FreeSWITCH echo 9196)
    async def rtt(self, dest, start_stream=False):
        c = await self.call("1000", dest)
        sid = None
        if start_stream:
            res = await self.cmd("media_stream_start", {"call_id": c.fs_id, "mode": "bidirectional", "legs": "caller",
                                                        "sample_rate": RATE, "url": f"ws://127.0.0.1:{WS_PORT}/echo", "token": "t"})
            sid = res["stream_id"]
            self.rt.behaviour[sid] = None
            st = await asyncio.wait_for(self.rt.wait_stream(sid), 5)
            st["echo"] = True
        await asyncio.sleep(1.0)
        now = time.monotonic()
        beeps = [now + 0.3 + i * 0.8 for i in range(5)]
        c.tx_plan = [(b, b + 0.1) for b in beeps]
        await asyncio.sleep(5)
        c.hangup()
        sent = [t for t, on in c.tx_on_log if on]
        got = [t for t, on in c.edges(now) if on]
        rtts = []
        for s in sent:
            later = [g for g in got if g > s]
            if later and later[0] - s < 0.8:
                rtts.append((later[0] - s) * 1000)
        return {"rtt_ms": [round(x, 1) for x in rtts], "median_ms": pct(rtts, .5), "stream_id": sid}

    # ---------------- bidirectional: buffer depth, mark accuracy, clear-to-silence
    async def t_bidi(self):
        c = await self.call("1000", "9300")
        res = await self.cmd("media_stream_start", {"call_id": c.fs_id, "mode": "bidirectional", "legs": "caller",
                                                    "sample_rate": RATE, "url": f"ws://127.0.0.1:{WS_PORT}/bidi", "token": "t"})
        sid = res["stream_id"]
        log = {"segments": [], "marks_sent": {}, "clear_at": None}

        async def behave(ws, st):
            # 1) paced: 5 tone segments of 400 ms at real time, each followed by a mark and 400 ms of silence
            await asyncio.sleep(1.0)
            for i in range(5):
                t_seg = time.monotonic()
                nxt = t_seg
                for _ in range(20):
                    await ws.send(TONE_16K_LE)
                    nxt += 0.02
                    await asyncio.sleep(max(0, nxt - time.monotonic()))
                name = f"m{i}"
                log["marks_sent"][name] = time.monotonic()
                await ws.send(json.dumps({"type": "mark", "name": name}))
                log["segments"].append((t_seg, time.monotonic()))
                await asyncio.sleep(0.4)
            # 2) clear: keep the play-out buffer full (bursts ahead of real time), then clear
            await asyncio.sleep(0.5)
            t_end = time.monotonic() + 1.5
            while True:
                for _ in range(10):
                    await ws.send(TONE_16K_LE)       # 200 ms burst; the gateway keeps <=100 ms of it
                if time.monotonic() >= t_end:
                    break
                await asyncio.sleep(0.06)
            await asyncio.sleep(0.005)               # buffer is full (100 ms of tone queued) right now
            log["clear_at"] = time.monotonic()
            await ws.send(json.dumps({"type": "clear"}))
        self.rt.behaviour[sid] = behave
        st = await asyncio.wait_for(self.rt.wait_stream(sid), 5)
        await asyncio.sleep(9.0)
        gw = await self.gw_stats(sid)
        c.hangup()
        await asyncio.sleep(0.5)
        edges = c.edges()
        # mark accuracy: echo time vs when the caller heard that segment end
        offs = [t for t, on in edges if not on]
        mark_err = []
        for name, t_sent in log["marks_sent"].items():
            echo = st["marks"].get(name)
            heard_end = next((t for t in offs if t > t_sent - 0.45), None)
            if echo and heard_end:
                mark_err.append((echo - heard_end) * 1000)
        # clear-to-silence: first silence after the clear
        sil = next((t for t, on in edges if not on and t > log["clear_at"]), None)
        return {"reply": res, "start_message": st["start"], "gateway": gw,
                "mark_echo_minus_heard_end_ms": [round(x, 1) for x in mark_err],
                "mark_abs_err_ms": {"p50": pct([abs(x) for x in mark_err], .5), "max": round(max(abs(x) for x in mark_err), 1) if mark_err else None},
                "marks_echoed": len(st["marks"]),
                "clear_to_silence_ms": round((sil - log["clear_at"]) * 1000, 1) if sil else None,
                "gateway_dropped_on_clear_ms": (gw.get("clears") or [{}])[-1].get("dropped_ms")}

    async def gw_stats(self, sid):
        r, w = await asyncio.open_connection("127.0.0.1", 8100)
        w.write(f"GET /streams/{sid}/stats HTTP/1.1\r\nHost: gw\r\nConnection: close\r\n\r\n".encode())
        raw = await r.read()
        w.close()
        return json.loads(raw.partition(b"\r\n\r\n")[2] or b"{}")

    # ---------------- load: N concurrent bidirectional echo streams
    async def t_load(self, n):
        names = ["zenconnect-media-gateway-1", "zenconnect-freeswitch-1", "zenconnect-rtpengine-1"]
        base = await docker_stats(names)
        calls, sids = [], []
        users = ["1000", "1001", "1002", "1003", "1004", "1005", "1023"]
        for i in range(n):
            c = await self.call(users[i % len(users)], "9300")
            res = await self.cmd("media_stream_start", {"call_id": c.fs_id, "mode": "bidirectional", "legs": "caller",
                                                        "sample_rate": RATE, "url": f"ws://127.0.0.1:{WS_PORT}/load", "token": "t"})
            st = await asyncio.wait_for(self.rt.wait_stream(res["stream_id"]), 5)
            st["echo"] = True
            now = time.monotonic()
            c.tx_plan = [(now, now + 3600)]
            calls.append(c)
            sids.append(res["stream_id"])
        await asyncio.sleep(4)
        t_a = time.monotonic()
        samples = [await docker_stats(names) for _ in range(3)]
        t_b = time.monotonic()
        stats = [await self.gw_stats(s) for s in sids]
        for c in calls:
            c.hangup()
        await asyncio.sleep(1)
        avg = {k: {"cpu_pct": round(sum(s[k]["cpu_pct"] for s in samples) / len(samples), 1),
                   "mem_mib": round(sum(s[k]["mem_mib"] for s in samples) / len(samples), 1)} for k in samples[0]}
        tx99 = [s["tx_gap_ms"]["p99"] for s in stats if s.get("tx_gap_ms", {}).get("p99")]
        rx99 = [s["rx_gap_ms"]["p99"] for s in stats if s.get("rx_gap_ms", {}).get("p99")]
        # a caller "hears its echo" when >=90 % of the packets in the measured window carry the tone
        win = [[e for t, e in c.rx if t_a <= t <= t_b] for c in calls]
        heard = sum(1 for w in win if w and sum(1 for e in w if e > ENERGY_ON) >= 0.9 * len(w))
        return {"streams": n, "idle": base, "loaded": avg, "calls_hearing_echo": heard,
                "echo_rms_p50": pct([e for w in win for e in w], .5),
                "worst_tx_gap_p99_ms": max(tx99) if tx99 else None, "worst_rx_gap_p99_ms": max(rx99) if rx99 else None,
                "host_free_mib": int(subprocess.run(["free", "-m"], capture_output=True, text=True).stdout.split("\n")[1].split()[6])}

    # ---------------- helpers for feature tests
    async def fs(self, cmd):
        p = await asyncio.create_subprocess_exec("docker", "exec", "zenconnect-freeswitch-1", "fs_cli", "-x", cmd,
                                                 stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        return (await p.communicate())[0].decode().strip()

    async def collect(self, subject, seconds):
        got = []

        async def cb(m):
            got.append((m.subject, json.loads(m.data)))
        sub = await self.nc.subscribe(subject, cb=cb)
        await asyncio.sleep(seconds)
        await sub.unsubscribe()
        return got

    # ---------------- B) PCI pause / resume (+ C) recording_ready)
    async def t_pci(self):
        c = await self.call("1000", "9196")
        now = time.monotonic()
        c.tx_plan = [(now, now + 60)]
        rel = f"pci-test/{c.fs_id}.wav"
        path = f"/var/lib/freeswitch/recordings/{rel}"
        await self.fs(f"uuid_setvar {c.fs_id} record_stereo true")
        rec = await self.fs(f"uuid_record {c.fs_id} start {path}")
        await self.fs(f"uuid_setvar {c.fs_id} zen_recording {path}")
        res = await self.cmd("media_stream_start", {"call_id": c.fs_id, "mode": "listen", "legs": "both", "sample_rate": RATE,
                                                    "url": f"ws://127.0.0.1:{WS_PORT}/pci", "token": "t"})
        st = await asyncio.wait_for(self.rt.wait_stream(res["stream_id"]), 5)
        await asyncio.sleep(1.5)
        t_p = time.monotonic()
        p = await self.cmd("pci_pause", {"call_id": c.fs_id})
        await asyncio.sleep(0.3)
        frames_before = len(st["frames"])
        await asyncio.sleep(2.0)
        frames_during = len(st["frames"]) - frames_before
        t_r = time.monotonic()
        r = await self.cmd("pci_resume", {"call_id": c.fs_id})
        await asyncio.sleep(1.5)
        frames_after = sum(1 for t, _, _ in st["frames"] if t > t_r + 0.2)
        ready = asyncio.ensure_future(self.collect(f"zc.{self.a.tenant}.call.recording_ready", 8))
        await asyncio.sleep(0.2)
        await self.fs(f"uuid_record {c.fs_id} stop {path}")
        events = await ready
        await self.cmd("media_stream_stop", {"stream_id": res["stream_id"]})
        c.hangup()
        texts = [m for _, m in st["texts"]]
        ev = next((d["data"] for s, d in events if d["data"].get("path") == rel), None)
        return {"record_start": rec[:3], "pause_reply": p, "resume_reply": r, "texts": texts,
                "frames_during_pause": frames_during, "frames_after_resume": frames_after,
                "recording_ready": ev}

    # ---------------- D) ai_agent route target with a stub voice runtime (ADR 0011 contract)
    async def t_ai(self):
        out = {}
        replies = {"mode": "ok", "fallback": None}

        async def voice(msg):
            env = json.loads(msg.data)
            out.setdefault("session_open", env)
            if replies["mode"] == "ok":
                rep = {"ok": True, "session_id": "sess-1", "url": f"ws://127.0.0.1:{WS_PORT}/ai", "token": "voice-tok",
                       "sample_rate": 16000}
                if replies["fallback"]:
                    rep["fallback"] = replies["fallback"]
            elif replies["mode"] == "refuse":
                rep = {"ok": False, "code": "agent_busy"}
            else:
                return  # no reply
            await msg.respond(json.dumps(rep).encode())
        sub = await self.nc.subscribe(f"zc.{self.a.tenant}.voice.cmd.session_open", cb=voice)
        enq = []

        async def acd_stub(msg):  # the ACD is stopped during phase 1c: answer enqueue ourselves
            enq.append(json.loads(msg.data).get("data"))
            await msg.respond(json.dumps({"ok": True, "contact_id": "c-named-1"}).encode())
        qsub = await self.nc.subscribe(f"zc.{self.a.tenant}.queue.cmd.enqueue", cb=acd_stub)
        evs = []

        async def on_ev(m):
            evs.append(json.loads(m.data))
        esub = await self.nc.subscribe(f"zc.{self.a.tenant}.call.ai_started", cb=on_ev)
        esub2 = await self.nc.subscribe(f"zc.{self.a.tenant}.call.ai_ended", cb=on_ev)

        async def ai_session(behave, target_extra=None):
            c = await self.call("1000", "9300")
            tgt = {"type": "ai_agent", "value": "billing-bot", "language": "en"}
            tgt.update(target_extra or {})
            r = await self.cmd("transfer", {"call_id": c.fs_id, "target": tgt})
            st = None
            if r.get("stream_id"):
                self.rt.behaviour[r["stream_id"]] = lambda ws, st_: behave(ws, st_, c)
                st = await asyncio.wait_for(self.rt.wait_stream(r["stream_id"]), 5)
            return c, r, st

        # 1) orderly end: the caller talks to the "AI", DTMF/PCI, then {type:end} + close -> PBX hangs up the caller
        async def ai_behave(ws, st, c):
            for _ in range(50):
                await ws.send(TONE_16K_LE)
                await asyncio.sleep(0.02)
            c.send_dtmf("5")                         # caller presses 5 ...
            await asyncio.sleep(0.4)
            await self.cmd("pci_pause", {"call_id": c.fs_id})
            await asyncio.sleep(0.2)
            c.send_dtmf("9")                         # ... and 9 while PCI-paused (must not reach the AI)
            await asyncio.sleep(0.4)
            await self.cmd("pci_resume", {"call_id": c.fs_id})
            await asyncio.sleep(0.3)
            await ws.send(json.dumps({"type": "end", "reason": "completed", "outcome": "resolved"}))
            await ws.close()
        c, r1, st = await ai_session(ai_behave, {"facts": {"identity.verified": True}, "inputs": {"plan": "gold"}, "node": {"max_turns": 4}})
        if st:
            out["ai_auth"] = st["auth"] == "Bearer voice-tok"
            out["ai_start"] = st["start"]
        await asyncio.sleep(3)
        out["caller_heard_ai"] = sum(1 for _, e in c.rx if e > ENERGY_ON)
        if st:
            out["dtmf_to_ai"] = [m.get("digit") for _, m in st["texts"] if m.get("type") == "dtmf"]
        out["caller_hung_up_by_pbx"] = not c.running
        c.hangup()
        out["ok_reply"] = r1

        # 2) socket closes without an end frame -> fallback from the session_open reply (voicemail 1004)
        replies["fallback"] = {"type": "voicemail", "value": "1004"}

        async def crash(ws, st, c):
            await asyncio.sleep(0.6)
            await ws.close()
        c, r, _ = await ai_session(crash, {"fallback": {"type": "voicemail", "value": "1005"}})
        await asyncio.sleep(1.5)
        out["no_end"] = {"reply_ok": r.get("ok"), "caller_up": c.running,
                         "now_at": await self.fs(f"uuid_getvar {c.fs_id} destination_number")}
        c.hangup()
        replies["fallback"] = None

        # 3) no reply fallback, route fallback used (same rule when the socket drops)
        c, r, _ = await ai_session(crash, {"fallback": {"type": "voicemail", "value": "1005"}})
        await asyncio.sleep(1.5)
        out["no_end_route"] = {"caller_up": c.running, "now_at": await self.fs(f"uuid_getvar {c.fs_id} destination_number")}
        c.hangup()

        # 4) handoff: the runtime sends call.cmd.transfer {queue, enqueue{queue_name,...}} then closes (no end frame)
        async def handoff(ws, st, c):
            await asyncio.sleep(0.6)
            out["handoff_reply"] = await self.cmd("transfer", {"call_id": c.fs_id, "target": {
                "type": "queue", "enqueue": {"queue_name": "support", "language": "en", "required_skills": ["billing"],
                                             "intent": "billing_dispute", "priority": 5}}})
            await ws.close()
        c, r, _ = await ai_session(handoff)
        await asyncio.sleep(2)
        out["handoff"] = {"caller_up": c.running, "now_at": await self.fs(f"uuid_getvar {c.fs_id} destination_number"),
                          "enqueue": enq[-1] if enq else None}
        c.hangup()

        # 5) no reply in 2 s -> fallback (voicemail of 1005)
        replies["mode"] = "silent"
        c2 = await self.call("1000", "9300")
        t0 = time.monotonic()
        r2 = await self.cmd("transfer", {"call_id": c2.fs_id, "target": {"type": "ai_agent", "value": "billing-bot",
                                                                          "fallback": {"type": "voicemail", "value": "1005"}}})
        out["noreply"] = {"reply": r2, "seconds": round(time.monotonic() - t0, 1),
                          "now_at": await self.fs(f"uuid_getvar {c2.fs_id} destination_number")}
        c2.hangup()
        await asyncio.sleep(0.5)
        for s_ in (sub, qsub, esub, esub2):
            await s_.unsubscribe()
        out["events"] = [{"type": e["type"], "data": e["data"]} for e in evs]
        return out

    # ---------------- transfer {type: play}, E) dial stub
    async def t_play_dial(self):
        await (await asyncio.create_subprocess_exec(
            "docker", "exec", "zenconnect-freeswitch-1", "sh", "-c",
            "mkdir -p /var/lib/freeswitch/prompts/acme.local && cp /usr/share/freeswitch/sounds/en/us/callie/ivr/8000/ivr-thank_you_for_calling.wav /var/lib/freeswitch/prompts/acme.local/thanks.wav")).wait()
        c = await self.call("1000", "9300")
        t0 = time.monotonic()
        r = await self.cmd("transfer", {"call_id": c.fs_id, "target": {"type": "play", "value": "thanks"}})
        for _ in range(100):
            if not c.running:
                break
            await asyncio.sleep(0.1)
        heard = sum(1 for t, e in c.rx if t > t0 and e > 300)
        res = {"play_reply": r, "hung_up_by_pbx": not c.running, "after_s": round(time.monotonic() - t0, 1),
               "prompt_packets": heard}
        c.hangup()
        res["dial_external"] = await self.cmd("dial", {"call_id": str(uuid.uuid4()), "to_number": "+15551234567", "caller_id_number": "+97143000000", "on_answer": {"type": "queue", "value": "8000"}},
                                         os.environ.get("ZC_NO_TRUNK_TENANT"))  # a tenant without trunks: no_route (full dial tests: phase1d)
        c2 = await self.call("1000", "9300")
        res["bad_play"] = await self.cmd("transfer", {"call_id": c2.fs_id, "target": {"type": "play", "value": "../etc/passwd"}})
        c2.hangup()
        return res

    async def run(self):
        await self.setup()
        out = {}
        tests = self.a.tests.split(",")
        if "listen" in tests:
            out["listen"] = await self.t_listen()
        if "bidi" in tests:
            out["bidirectional"] = await self.t_bidi()
        if "rtt" in tests:
            base = await self.rtt("9196")
            gw = await self.rtt("9300", start_stream=True)
            out["mouth_to_ear"] = {"freeswitch_echo_rtt": base, "through_gateway_rtt": gw,
                                   "added_round_trip_ms": round(gw["median_ms"] - base["median_ms"], 1)
                                   if gw["median_ms"] and base["median_ms"] else None}
        if "pci" in tests:
            out["pci"] = await self.t_pci()
        if "ai" in tests:
            out["ai"] = await self.t_ai()
        if "play" in tests:
            out["play_dial"] = await self.t_play_dial()
        if "load" in tests:
            out["load"] = [await self.t_load(int(n)) for n in self.a.load.split(",")]
        await self.nc.close()
        self.ws_server.close()
        print(json.dumps(out))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--creds", required=True)
    ap.add_argument("--tenant", required=True)
    ap.add_argument("--tests", default="listen,bidi,rtt")
    ap.add_argument("--load", default="10")
    asyncio.run(Spike(ap.parse_args()).run())
