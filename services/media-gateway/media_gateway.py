#!/usr/bin/env python3
"""ZenConnect media gateway: FreeSWITCH call audio <-> WebSocket (AI voice agent, copilot).

FreeSWITCH bridges (bidirectional) or eavesdrops (listen) a call to this gateway over SIP/RTP on the
host address (never opened in ufw). Each gateway leg belongs to one media stream registered by
pbx-control through the loopback control API. The gateway then talks to the runtime's WebSocket:

  -> {"type":"start", stream_id, call_id, tenant_id, mode, legs, sample_rate, channels, mixed}
  -> binary: 20 ms frames, L16 little-endian PCM at sample_rate (mono)
  -> {"type":"dtmf","digit"} {"type":"pause","reason"} {"type":"resume"} {"type":"stop","reason"}
  <- binary: L16 LE mono at sample_rate, any length (bidirectional only): appended to the play-out buffer
  <- {"type":"clear"}: drop everything buffered, at once
  <- {"type":"mark","name"}: echoed back as {"type":"mark","name"} when playback reaches that point

Play-out: one RTP frame every 20 ms from a monotonic clock; silence when the buffer is empty. The buffer
holds at most PLAYOUT_MAX_MS (default 100 ms) of audio ahead of the playhead; the runtime should send
audio at real time (anything beyond the cap is dropped and counted).

AMD (mode "amd", no WebSocket): the gateway leg eavesdrops on a dialled call and an energy/silence
detector classifies the first seconds after answer as human | machine | unknown (see Amd below); the
result is in GET /streams/<id>/stats ("amd") and pbx-control publishes call.amd.

Control API (127.0.0.1:GW_HTTP_PORT, JSON):
  POST /streams {stream_id, call_id, tenant_id, mode (listen|bidirectional|amd), legs, sample_rate, url, token, amd?, target?, leg?}
         (target: the leg it hears, when that is not call_id; leg: its own one in FreeSWITCH. /stats says both again)
  POST /streams/<id>/pause {reason}   POST /streams/<id>/resume   DELETE /streams/<id>
  GET  /streams/<id>/stats            GET /healthz   GET /stats
Standard library + websockets only.
"""
import array
import asyncio
import json
import logging
import math
import os
import random
import re
import socket
import struct
import time
import urllib.parse
from collections import deque

import websockets

log = logging.getLogger("media-gateway")
logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")
ENV = os.environ.get
SIP_IP = ENV("SIP_IP", "127.0.0.1")
SIP_PORT = int(ENV("GW_SIP_PORT", "5098"))
FS_PORT = int(ENV("FS_PORT", "5070"))
RTP_IP = ENV("GW_RTP_IP", "127.0.0.1")
RTP_MIN, RTP_MAX = int(ENV("GW_RTP_PORT_MIN", "22000")), int(ENV("GW_RTP_PORT_MAX", "22999"))
HTTP_PORT = int(ENV("GW_HTTP_PORT", "8100"))
PLAYOUT_MAX_MS = int(ENV("PLAYOUT_MAX_MS", "100"))
L16_ORDER = ENV("L16_RTP_BYTE_ORDER", "be")  # RTP L16 is network byte order (RFC 3551); FreeSWITCH 1.10 complies
# FreeSWITCH sends a key on only when the caller has let go of it (26 to 67 ms later, measured), with its length, and one key
# after another: a quick one waits until a long one before it was sent (measured: up to 1.9 s). So a key of a payment can look
# new after it, see Key. A key held for more than 8.2 s cannot be told: FreeSWITCH passes on the length of its last part only.
KEY_LAG_S = 0.15
KEY_GAP_S = 0.3  # a key that waited follows the one before within this time (measured: 40 ms, up to 214 when the machine stalls)
PACKET_S = 0.02  # FreeSWITCH sends one packet in this time, sound or key: so much longer for each one that was lost in between
STREAM_TTL_S = 30  # a registered stream must be dialled within this time
# Liveness of the runtime's WebSocket (build plan P2-07): a runtime that dies closes the socket at once; one that
# hangs (frozen process, cut network) misses its pongs and the stream ends within interval + timeout seconds, so
# pbx-control's fallback puts the caller through to a person within about 3 s either way.
WS_PING_INTERVAL_S = float(ENV("WS_PING_INTERVAL_S", "0.5"))
WS_PING_TIMEOUT_S = float(ENV("WS_PING_TIMEOUT_S", "1.25"))
# After a missed pong websockets sends a close frame and waits close_timeout (library default 10 s) for the
# peer's answer before dropping the socket; a frozen runtime never answers, so keep that wait short.
WS_CLOSE_TIMEOUT_S = float(ENV("WS_CLOSE_TIMEOUT_S", "0.25"))

# ----------------------------------------------------------------------------- codecs
def _ulaw_dec(b):
    b = ~b & 0xFF
    sign, exp, man = b & 0x80, (b >> 4) & 0x07, b & 0x0F
    s = ((man << 3) + 0x84) << exp
    s -= 0x84
    return -s if sign else s


def _alaw_dec(a):
    a ^= 0x55
    sign, exp, man = a & 0x80, (a & 0x70) >> 4, a & 0x0F
    s = (man << 4) + 8 if exp == 0 else ((man << 4) + 0x108) << (exp - 1)
    return s if sign else -s


ULAW_DEC = [_ulaw_dec(i) for i in range(256)]
ALAW_DEC = [_alaw_dec(i) for i in range(256)]


def _lin2ulaw(s):
    BIAS, CLIP = 0x84, 32635
    sign = 0x80 if s < 0 else 0
    s = min(abs(s), CLIP) + BIAS
    exp = 7
    for e in range(7, -1, -1):
        if s & (0x80 << e):
            exp = e
            break
    man = (s >> (exp + 3)) & 0x0F
    return ~(sign | (exp << 4) | man) & 0xFF


def _lin2alaw(s):
    sign = 0x80 if s >= 0 else 0
    s = min(abs(s), 32767) >> 3
    if s < 32:
        v = s >> 1
        exp = 0
    else:
        exp = s.bit_length() - 5
        v = (s >> exp) & 0x0F
        exp = min(exp, 7)
    return ((sign | (exp << 4) | v) ^ 0x55) & 0xFF


ULAW_ENC = bytes(_lin2ulaw(s - 32768) for s in range(65536))
ALAW_ENC = bytes(_lin2alaw(s - 32768) for s in range(65536))


def decode(payload, codec, order):
    """-> list of ints (codec rate)."""
    if codec == "PCMU":
        return [ULAW_DEC[b] for b in payload]
    if codec == "PCMA":
        return [ALAW_DEC[b] for b in payload]
    fmt = ("<" if order == "le" else ">") + "%dh" % (len(payload) // 2)
    return list(struct.unpack(fmt, payload[: len(payload) // 2 * 2]))


def encode(samples, codec, order):
    if codec == "PCMU":
        return bytes(ULAW_ENC[(s + 32768) & 0xFFFF] for s in samples)
    if codec == "PCMA":
        return bytes(ALAW_ENC[(s + 32768) & 0xFFFF] for s in samples)
    return struct.pack(("<" if order == "le" else ">") + "%dh" % len(samples), *samples)


def resample(samples, src, dst):
    """Linear interpolation between 8 kHz and 16 kHz (2x / 0.5x)."""
    if src == dst:
        return samples
    if dst == 2 * src:
        out = []
        for i, s in enumerate(samples):
            n = samples[i + 1] if i + 1 < len(samples) else s
            out += [s, (s + n) // 2]
        return out
    if src == 2 * dst:
        return [(samples[i] + samples[i + 1]) // 2 for i in range(0, len(samples) - 1, 2)]
    raise ValueError(f"unsupported resample {src}->{dst}")


def swap16(data):
    """Byte-swap 16-bit samples (network order <-> little-endian) at C speed."""
    a = array.array("h")
    a.frombytes(bytes(data[: len(data) // 2 * 2]))
    a.byteswap()
    return a.tobytes()


def le_bytes(samples):
    return struct.pack("<%dh" % len(samples), *samples)


def from_le(data):
    return list(struct.unpack("<%dh" % (len(data) // 2), data[: len(data) // 2 * 2]))


def energy(samples):
    return math.sqrt(sum(s * s for s in samples) / max(1, len(samples)))


# ----------------------------------------------------------------------------- AMD
class Amd:
    """Answering-machine detection from energy and silence only (no speech recognition).

    Classic rules (like Asterisk's app_amd): a person says a short greeting ("Hello?") and waits; a
    machine talks on (a long greeting, many words) or the line stays silent. Per 20 ms frame a frame is
    voiced when its RMS is above max(min_energy, 4 x the noise floor). Decisions:
      - no voice within initial_silence_ms                     -> unknown (could be either)
      - voice that runs past greeting_ms without a pause of
        after_greeting_silence_ms, or more than max_words words -> machine
      - a greeting shorter than greeting_ms, then after_greeting_silence_ms of silence -> human
      - nothing decided by total_ms                              -> unknown
    """
    DEFAULTS = {"initial_silence_ms": 2500, "greeting_ms": 1500, "after_greeting_silence_ms": 800,
                "total_ms": 5000, "min_word_ms": 100, "between_words_ms": 50, "max_words": 4, "min_energy": 300}

    def __init__(self, cfg):
        self.p = dict(self.DEFAULTS)
        for k, v in (cfg or {}).items():
            if k in self.p and isinstance(v, (int, float)) and 0 <= v <= 60000:
                self.p[k] = v
        self.t = 0                 # ms of audio analysed
        self.noise = 100.0
        self.run = 0               # ms of the current voiced run
        self.silence = 0           # ms of the current silence
        self.in_word = False
        self.words = 0
        self.first_voice = None    # ms when the first word started
        self.result = None

    def decide(self, result, reason):
        self.result = {"result": result, "detect_ms": self.t, "reason": reason, "words": self.words,
                       "greeting_ms": (self.t - self.silence - self.first_voice) if self.first_voice is not None else 0}

    def feed(self, samples):
        """One 20 ms frame (any rate)."""
        if self.result:
            return
        p = self.p
        self.t += 20
        e = energy(samples)
        voiced = e > max(p["min_energy"], 4 * self.noise)
        if voiced:
            self.silence = 0
            self.run += 20
            if not self.in_word and self.run >= p["min_word_ms"]:
                self.in_word = True
                self.words += 1
                if self.first_voice is None:
                    self.first_voice = self.t - self.run
                if self.words > p["max_words"]:
                    return self.decide("machine", "max_words")
            if self.first_voice is not None and self.t - self.first_voice >= p["greeting_ms"]:
                return self.decide("machine", "long_greeting")
        else:
            self.noise = 0.95 * self.noise + 0.05 * min(e, 4 * self.noise)
            self.run = 0
            self.silence += 20
            if self.in_word and self.silence >= p["between_words_ms"]:
                self.in_word = False
            if self.first_voice is None and self.t >= p["initial_silence_ms"]:
                return self.decide("unknown", "initial_silence")
            if self.first_voice is not None and self.silence >= p["after_greeting_silence_ms"]:
                return self.decide("human", "short_greeting")
            if self.first_voice is not None and self.t - self.silence - self.first_voice >= p["greeting_ms"]:
                return self.decide("machine", "long_greeting")
        if self.t >= p["total_ms"]:
            self.decide("unknown", "max_time")


# ----------------------------------------------------------------------------- stream
class Stream:
    def __init__(self, cfg):
        self.id = cfg["stream_id"]
        self.cfg = cfg
        self.rate = int(cfg.get("sample_rate", 16000))
        self.mode = cfg.get("mode", "listen")
        self.frame = self.rate // 50  # samples per 20 ms
        self.created = time.monotonic()
        self.leg = None
        self.ws = None
        self.media_epoch = 0  # invalidate pending sends across a pause, even if already resumed
        self.paused = False
        self.resumed = None          # when the last pause ended
        self.closed = False
        self.end = None              # {"reason","outcome"} once the runtime sent {type:"end"}
        self.amd = Amd(cfg.get("amd")) if self.mode == "amd" else None
        self.playout = deque()       # items: 20 ms L16 LE frames (bytes, stream rate) or ("mark", name)
        self.pending = b""           # partial frame from the runtime (L16 LE bytes)
        self.stats = {"frames_to_ws": 0, "frames_played": 0, "frames_silence": 0, "overflow_frames": 0,
                      "rx_gaps_ms": [], "tx_gaps_ms": [], "depth_ms": [], "clears": [], "marks": 0,
                      "dtmf": 0, "ws_connect_ms": None}

    def buffered_frames(self):
        return sum(1 for x in self.playout if not isinstance(x, tuple))


class Key:
    """A key as FreeSWITCH sends it on (one RTP event), without the digit. before: the key sent just before it, if any."""

    def __init__(self, now, epoch, before):
        self.first = self.heard = now
        self.lost = 0  # Leg.lost when it was last heard
        self.epoch, self.earlier, self.length = epoch, 0.0, 0.0
        self.over = self.done = False
        self.after = None  # it waited for another key: the caller had let go of that one by then, no more is known
        if before and before.over:
            self.after = before.released()
        elif before:  # the next part of a long one (RFC 4733, 2.5.1.3)
            self.first, self.epoch, self.after, self.earlier = before.first, before.epoch, before.after, before.length

    def pressed(self):
        """The earliest time at which the caller can have pressed it."""
        at = self.first - self.length - KEY_LAG_S
        return at if self.after is None else min(at, self.after)

    def released(self):
        """The earliest time at which the caller can have let go of it. The length can be 20 ms too long (measured), or six
        times with a caller whose keys run at 48000 Hz: no more than a tap is counted."""
        at = self.first - KEY_LAG_S
        return at if self.after is None else min(at, self.after + min(self.length - 0.02, 0.06))

    def holds_up(self, now, lost):
        """Whether a key that starts now may have waited for this one. What was lost since then can be the end of this one, or
        another key that waited."""
        return now < max(self.heard, self.first + self.length) + KEY_GAP_S + (lost - self.lost) * PACKET_S


class Leg(asyncio.DatagramProtocol):
    """RTP endpoint of one gateway SIP leg."""

    def __init__(self, gw, stream, call_id_hdr, codec, pt, rate, remote, dtmf_pt):
        self.gw, self.stream, self.sip_call_id = gw, stream, call_id_hdr
        self.codec, self.pt, self.crate, self.remote, self.dtmf_pt = codec, pt, rate, remote, dtmf_pt
        self.transport = None
        self.ssrc = random.getrandbits(32)
        self.seq = random.getrandbits(16)
        self.ts = random.getrandbits(32)
        self.order = L16_ORDER
        n = rate // 50
        self.silence = {"PCMU": b"\xff" * n, "PCMA": b"\xd5" * n}.get(codec, b"\x00\x00" * n)
        self.last_rx = None
        self.dtmf_events = {}  # (SSRC, RTP timestamp) -> Key
        self.last_key = None   # the newest of them
        self.newest = None     # (SSRC, sequence number) of the newest packet
        self.lost = 0          # how many packets never came, by the sequence numbers
        self.task = None

    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, data, addr):
        if self.stream.closed or len(data) < 12 or addr[0] != self.remote[0]:
            return
        # CSRCs, header extensions and padding are not audio or keypad data.
        if data[0] >> 6 != 2:
            return
        seq, ssrc = struct.unpack_from("!H", data, 2)[0], struct.unpack_from("!I", data, 8)[0]
        step = (seq - self.newest[1]) & 0xFFFF if self.newest and self.newest[0] == ssrc else 1
        if 0 < step < 0x8000:  # not a repeated or a late one
            self.newest = ssrc, seq
            self.lost += step - 1
        pt = data[1] & 0x7F
        if pt not in (self.pt, self.dtmf_pt):
            return
        start, end = 12 + 4 * (data[0] & 0x0F), len(data)
        if data[0] & 0x10:
            if start + 4 > end:
                return
            words = struct.unpack_from("!H", data, start + 2)[0]
            start += 4 + 4 * words
        if data[0] & 0x20:
            if not data[-1]:
                return
            end -= data[-1]
        if end <= start:
            return
        payload = data[start:end]
        self.remote = addr
        st = self.stream
        if pt == self.dtmf_pt:
            if len(payload) < 4:
                return
            # An event can begin during a payment but end after it. Remember its
            # identity, not its digit, through delayed or repeated end packets.
            event = struct.unpack_from("!II", data, 4)
            events, now = self.dtmf_events, time.monotonic()
            key = events.get(event)
            if key is None:
                if len(events) >= 128:
                    events.pop(next(iter(events)))
                last = self.last_key
                # A packet comes every 20 ms with the length so far: if the first ones were lost, it began that much earlier.
                first = now - max(0.0, int.from_bytes(payload[2:4], "big") / 8000 - 0.02)
                key = Key(first, st.media_epoch, last if last and last.holds_up(first, self.lost) else None)
                events[event] = self.last_key = key
            if not key.over:  # the end is sent three times
                key.heard, key.lost = now, self.lost
                key.length = key.earlier + int.from_bytes(payload[2:4], "big") / 8000
                key.over = bool(payload[1] & 0x80)
            if st.paused or key.epoch != st.media_epoch:
                key.done = True
            if key.over and not key.done:
                key.done = True
                if st.resumed is not None and key.pressed() < st.resumed:
                    return
                digit = "0123456789*#ABCD"[payload[0]] if payload[0] < 16 else str(payload[0])
                st.stats["dtmf"] += 1
                self.gw.send_json(st, {"type": "dtmf", "digit": digit})
            return
        now = time.monotonic()
        if self.last_rx is not None:
            st.stats["rx_gaps_ms"].append(round((now - self.last_rx) * 1000, 2))
        self.last_rx = now
        if st.amd is not None:
            if st.amd.result is None:
                st.amd.feed(decode(payload, self.codec, self.order))
                if st.amd.result:
                    log.info("stream %s: amd %s", st.id, st.amd.result)
            return
        if st.ws is None or st.paused:
            return
        if self.codec == "L16" and self.crate == st.rate:
            data = swap16(payload) if self.order == "be" else bytes(payload)   # fast path: one C-level swap
        else:
            data = le_bytes(resample(decode(payload, self.codec, self.order), self.crate, st.rate))
        self.gw.send_audio(st, data)

    async def playout(self):
        """Send one RTP frame every 20 ms (monotonic schedule)."""
        st = self.stream
        nxt = time.monotonic()
        last = None
        cframe = self.crate // 50
        while not st.closed and self.transport:
            nxt += 0.02
            frame = None
            while st.playout and isinstance(st.playout[0], tuple):
                _, name = st.playout.popleft()
                st.stats["marks"] += 1
                self.gw.send_json(st, {"type": "mark", "name": name})
            if st.playout:
                frame = st.playout.popleft()
                st.stats["frames_played"] += 1
            else:
                st.stats["frames_silence"] += 1
            st.stats["depth_ms"].append(st.buffered_frames() * 20)
            if frame is None:
                payload = self.silence
            elif self.codec == "L16" and self.crate == st.rate:
                payload = swap16(frame) if self.order == "be" else frame  # fast path
            else:
                payload = encode(resample(from_le(frame), st.rate, self.crate), self.codec, self.order)
            hdr = struct.pack("!BBHII", 0x80, self.pt, self.seq & 0xFFFF, self.ts & 0xFFFFFFFF, self.ssrc)
            self.seq += 1
            self.ts += cframe
            self.transport.sendto(hdr + payload, self.remote)
            now = time.monotonic()
            if last is not None:
                st.stats["tx_gaps_ms"].append(round((now - last) * 1000, 2))
            last = now
            await asyncio.sleep(max(0, nxt - time.monotonic()))


class Gateway:
    def __init__(self):
        self.streams = {}
        self.sip = None
        self.pending_invites = {}  # sip call-id -> INVITE whose RTP port is being opened: stream, key, hdrs, cancelled
        self.used_ports = set()
        self.dialogs = {}  # sip call-id -> dict(stream, leg, headers for BYE)

    # --- WebSocket side
    def send_json(self, st, obj):
        if st.ws is not None:
            epoch = st.media_epoch if obj.get("type") == "dtmf" else None
            asyncio.ensure_future(self._ws_send(st, json.dumps(obj), epoch))

    def send_audio(self, st, data):
        if st.ws is not None:
            asyncio.ensure_future(self._ws_send(st, data, st.media_epoch))

    async def _ws_send(self, st, msg, epoch=None):
        # Audio or keypad data may have been queued before pause/stop. Control messages still go through.
        if epoch is not None and (st.closed or st.paused or epoch != st.media_epoch):
            return
        try:
            await st.ws.send(msg)
            if isinstance(msg, (bytes, bytearray)):
                st.stats["frames_to_ws"] += 1
        except Exception:  # noqa: BLE001
            pass

    async def run_ws(self, st):
        if st.closed:
            return
        cfg = st.cfg
        url = cfg["url"]
        headers = {}
        if cfg.get("token"):
            # ADR 0011: single-use token in the query string (also sent as a bearer header)
            url += ("&" if "?" in url else "?") + "token=" + urllib.parse.quote(cfg["token"], safe="")
            headers["Authorization"] = f"Bearer {cfg['token']}"
        t0 = time.monotonic()
        try:
            async with websockets.connect(url, additional_headers=headers, open_timeout=5,
                                          ping_interval=WS_PING_INTERVAL_S or None, ping_timeout=WS_PING_TIMEOUT_S or None,
                                          close_timeout=WS_CLOSE_TIMEOUT_S,
                                          max_size=2 ** 20, compression=None) as ws:
                if st.closed:  # the call ended during the handshake
                    return
                st.ws = ws
                st.stats["ws_connect_ms"] = round((time.monotonic() - t0) * 1000, 1)
                # ADR 0010: listen on both legs is mono mixed with stock FreeSWITCH -> legs "mixed", channels 1
                legs = "mixed" if st.mode == "listen" and cfg.get("legs") == "both" else cfg.get("legs", "caller")
                await ws.send(json.dumps({
                    "type": "start", "stream_id": st.id, "call_id": cfg["call_id"], "tenant_id": cfg["tenant_id"],
                    "mode": st.mode, "legs": legs, "sample_rate": st.rate, "channels": 1,
                    "encoding": "L16LE", "frame_ms": 20}))
                if st.paused:  # before there was anybody to tell
                    self.send_json(st, {"type": "pause", "reason": "pci"})
                async for msg in ws:
                    if isinstance(msg, (bytes, bytearray)):
                        if st.mode == "bidirectional":
                            self.queue_audio(st, bytes(msg))
                        continue
                    try:
                        m = json.loads(msg)
                    except ValueError:
                        continue
                    if m.get("type") == "clear":
                        t = time.monotonic()
                        dropped = st.buffered_frames()
                        st.playout = deque(x for x in st.playout if isinstance(x, tuple))  # marks survive
                        st.pending = b""
                        st.stats["clears"].append({"dropped_ms": dropped * 20, "at": t})
                    elif m.get("type") == "mark" and m.get("name") is not None:
                        st.playout.append(("mark", str(m["name"])[:128]))
                    elif m.get("type") == "end":
                        # ADR 0011: orderly end of the session (a close without it means "hand off")
                        st.end = {"reason": str(m.get("reason", ""))[:64], "outcome": str(m.get("outcome", ""))[:64]}
        except Exception as e:  # noqa: BLE001
            log.warning("stream %s websocket ended: %s", st.id, type(e).__name__)
        finally:
            st.ws = None
            if not st.closed:  # runtime went away: end the gateway leg
                await self.hangup(st, "websocket_closed")

    def queue_audio(self, st, data):
        """Split runtime audio (L16 LE bytes) into 20 ms frames on the play-out queue (cap PLAYOUT_MAX_MS)."""
        buf = st.pending + data
        n = st.frame * 2
        cap = PLAYOUT_MAX_MS // 20
        i = 0
        while len(buf) - i >= n:
            if st.buffered_frames() >= cap:
                st.stats["overflow_frames"] += 1
            else:
                st.playout.append(buf[i:i + n])
            i += n
        st.pending = buf[i:]

    # --- control
    def register(self, cfg):
        sid = cfg.get("stream_id", "")
        if not re.fullmatch(r"[0-9a-f-]{36}", sid) or cfg.get("mode") not in ("listen", "bidirectional", "amd"):
            raise ValueError("bad stream_id/mode")
        if int(cfg.get("sample_rate", 16000)) not in (8000, 16000):
            raise ValueError("sample_rate must be 8000 or 16000")
        if cfg["mode"] != "amd" and not re.match(r"^wss?://", cfg.get("url", "")):
            raise ValueError("url must be ws:// or wss://")
        self.streams[sid] = Stream(cfg)

    async def hangup(self, st, reason):
        if st.closed:
            return
        st.closed = True
        self.send_json(st, {"type": "stop", "reason": reason})
        try:
            await asyncio.sleep(0.05)
            if st.ws is not None:
                await st.ws.close()
        except Exception as e:  # noqa: BLE001
            log.warning("stream %s: websocket not closed: %s", st.id, type(e).__name__)
        finally:  # the leg and its port go whatever the runtime does
            if st.leg is not None:
                await self.send_bye(st)
            self.cleanup(st)

    def cleanup(self, st):
        st.closed = True
        if st.leg is not None:
            if st.leg.transport:
                port = st.leg.transport.get_extra_info("sockname")[1]
                self.used_ports.discard(port)
                st.leg.transport.close()
            st.leg.transport = None
        self.dialogs = {k: v for k, v in self.dialogs.items() if v["stream"] is not st}
        asyncio.get_running_loop().call_later(60, self.streams.pop, st.id, None)

    def summary(self, st):
        s = st.stats

        def pct(xs, p):
            xs = sorted(xs)
            return xs[min(len(xs) - 1, int(len(xs) * p))] if xs else None
        rx, tx, dp = s["rx_gaps_ms"], s["tx_gaps_ms"], s["depth_ms"]
        return {"stream_id": st.id, "call_id": st.cfg.get("call_id"), "tenant_id": st.cfg.get("tenant_id"), "target": st.cfg.get("target"), "leg": st.cfg.get("leg"),
                "paused": st.paused,
                "mode": st.mode, "sample_rate": st.rate, "closed": st.closed, "end": st.end,
                "codec": st.leg.codec if st.leg else None, "l16_order": st.leg.order if st.leg else None,
                "ws_connect_ms": s["ws_connect_ms"], "frames_to_ws": s["frames_to_ws"],
                "frames_played": s["frames_played"], "frames_silence": s["frames_silence"],
                "overflow_frames": s["overflow_frames"], "marks": s["marks"], "dtmf": s["dtmf"],
                "rx_gap_ms": {"p50": pct(rx, .5), "p99": pct(rx, .99), "max": max(rx) if rx else None, "n": len(rx)},
                "tx_gap_ms": {"p50": pct(tx, .5), "p99": pct(tx, .99), "max": max(tx) if tx else None, "n": len(tx)},
                "depth_ms": {"p50": pct(dp, .5), "p99": pct(dp, .99), "max": max(dp) if dp else None},
                "clears": [{"dropped_ms": c["dropped_ms"]} for c in s["clears"]],
                "amd": st.amd.result if st.amd else None}

    # --- SIP
    async def handle_sip(self, data, addr):
        text = data.decode("utf-8", "replace")
        head, _, body = text.partition("\r\n\r\n")
        lines = head.split("\r\n")
        start = lines[0]
        hdrs = {}
        for ln in lines[1:]:
            k, _, v = ln.partition(":")
            hdrs.setdefault(k.strip().lower(), []).append(v.strip())
        h = lambda k: (hdrs.get(k) or [""])[0]  # noqa: E731
        if start.startswith("SIP/2.0"):
            return  # responses to our BYE
        method = start.split(" ", 1)[0]
        cid = h("call-id")
        if addr[0] != SIP_IP or addr[1] != FS_PORT:
            log.warning("dropping SIP from %s:%s", *addr)
            return
        if method == "INVITE":
            await self.on_invite(start, hdrs, h, body, addr)
        elif method == "ACK":
            pass
        elif method == "BYE":
            self.reply(addr, hdrs, 200, "OK")
            d = self.dialogs.pop(cid, None)
            if d:
                st = d["stream"]
                st.leg_bye = True
                await self.hangup(st, "hangup")  # dialog removed above, no BYE back to peer
        elif method == "CANCEL":
            pending = self.pending_invites.get(cid)
            if pending and pending["key"] == self.invite_key(h):
                self.reply(addr, hdrs, 200, "OK")
                if not pending["cancelled"]:
                    pending["cancelled"] = True
                    self.cleanup(pending["stream"])
                    self.reply(addr, pending["hdrs"], 487, "Request Terminated")
            elif cid in self.dialogs:
                self.reply(addr, hdrs, 200, "OK")  # final INVITE response already sent, only BYE ends the call
            else:
                self.reply(addr, hdrs, 481, "Call/Transaction Does Not Exist")
        elif method == "OPTIONS":
            self.reply(addr, hdrs, 200, "OK")
        else:
            self.reply(addr, hdrs, 405, "Method Not Allowed")

    @staticmethod
    def invite_key(h):
        """A CANCEL and a repeated INVITE belong to the INVITE with the same key (RFC 3261, 9.1 and 17.2.3)."""
        return h("cseq").partition(" ")[0], h("via"), h("from"), h("to")

    async def on_invite(self, start, hdrs, h, body, addr):
        cid = h("call-id")
        if cid in self.pending_invites:
            pending = self.pending_invites[cid]
            if pending["key"] != self.invite_key(h):
                self.reply(addr, hdrs, 491, "Request Pending")
            elif pending["cancelled"]:
                self.reply(addr, hdrs, 487, "Request Terminated")
            else:
                self.reply(addr, hdrs, 100, "Trying")
            return
        if cid in self.dialogs:  # retransmission
            self.reply(addr, hdrs, 200, "OK", body=self.dialogs[cid]["sdp"], to_tag=self.dialogs[cid]["tag"])
            return
        m = re.match(r"INVITE sip:zcgw-([0-9a-f-]{36})@", start)
        st = self.streams.get(m.group(1)) if m else None
        taken = st and (st.leg is not None or any(p["stream"] is st for p in self.pending_invites.values()))
        if not st or st.closed or taken or time.monotonic() - st.created > STREAM_TTL_S:
            self.reply(addr, hdrs, 404, "Not Found")
            return
        self.reply(addr, hdrs, 100, "Trying")
        c = re.search(r"(?m)^c=IN IP4 (\S+)", body)
        mm = re.search(r"(?m)^m=audio (\d+) RTP/AVP ([\d ]+)", body)
        if not c or not mm:
            self.reply(addr, hdrs, 488, "Not Acceptable Here")
            return
        pts = mm.group(2).split()
        audio = re.split(r"(?m)^m=", body[mm.end():], maxsplit=1)[0]
        rtpmap = dict(re.findall(r"(?m)^a=rtpmap:(\d+) ([^\s/]+/\d+)", audio))
        choice = None
        for want in (f"L16/{st.rate}", "L16/16000", "L16/8000", "PCMU/8000", "PCMA/8000"):
            for pt in pts:
                name = rtpmap.get(pt) or {"0": "PCMU/8000", "8": "PCMA/8000"}.get(pt)
                if name and name.upper() == want.upper():
                    choice = (want.split("/")[0], int(pt), int(want.split("/")[1]))
                    break
            if choice:
                break
        if not choice:
            self.reply(addr, hdrs, 488, "Not Acceptable Here")
            return
        # Only a payload type that this offer has for keys, with its own clock. Their length is read at 8000 Hz whatever that
        # clock is: FreeSWITCH offers the stream's rate, but passes on the caller's units (a press of 2 s is 16000, measured).
        dtmf_pt, dtmf_rate = next(
            ((int(p), hz) for hz in (8000, choice[2]) for p in pts
             if 96 <= int(p) <= 127 and rtpmap.get(p, "").lower() == f"telephone-event/{hz}"),
            (None, 8000))
        pending = {"stream": st, "key": self.invite_key(h), "hdrs": hdrs, "cancelled": False}
        self.pending_invites[cid] = pending
        try:
            port = await self.open_rtp(st, cid, choice, (c.group(1), int(mm.group(1))), dtmf_pt)
        finally:
            self.pending_invites.pop(cid, None)
        if pending["cancelled"]:
            if port is not None:
                self.cleanup(st)
            return
        if st.closed:  # DELETE may arrive while waiting for the RTP socket
            if port is not None:
                self.cleanup(st)
            self.reply(addr, hdrs, 404, "Not Found")
            return
        if port is None:
            self.reply(addr, hdrs, 503, "Service Unavailable")
            return
        codec, pt, rate = choice
        sdp = (f"v=0\r\no=zcgw {random.getrandbits(31)} 1 IN IP4 {RTP_IP}\r\ns=zc media gateway\r\n"
               f"c=IN IP4 {RTP_IP}\r\nt=0 0\r\nm=audio {port} RTP/AVP {pt}" + (f" {dtmf_pt}" if dtmf_pt else "") + "\r\n"
               f"a=rtpmap:{pt} {codec}/{rate}\r\n" + (f"a=rtpmap:{dtmf_pt} telephone-event/{dtmf_rate}\r\na=fmtp:{dtmf_pt} 0-15\r\n" if dtmf_pt else "")
               + "a=ptime:20\r\na=sendrecv\r\n")
        tag = "%08x" % random.getrandbits(32)
        self.dialogs[cid] = {"stream": st, "leg": st.leg, "hdrs": hdrs, "sdp": sdp, "tag": tag, "addr": addr,
                             "contact": re.search(r"<([^>]+)>", h("contact")).group(1) if "<" in h("contact") else h("contact"),
                             "from": h("from"), "to": h("to") + ";tag=" + tag, "rr": hdrs.get("record-route", [])}
        self.reply(addr, hdrs, 200, "OK", body=sdp, to_tag=tag)
        if st.mode != "amd":
            asyncio.ensure_future(self.run_ws(st))
        st.leg.task = asyncio.ensure_future(st.leg.playout())
        log.info("stream %s: leg up (%s/%d), %s", st.id, codec, rate, st.mode)

    async def open_rtp(self, st, cid, choice, remote, dtmf_pt):
        loop = asyncio.get_running_loop()
        for _ in range(50):
            port = random.randrange(RTP_MIN, RTP_MAX, 2)
            if port in self.used_ports:
                continue
            try:
                leg = Leg(self, st, cid, choice[0], choice[1], choice[2], remote, dtmf_pt)
                await loop.create_datagram_endpoint(lambda: leg, local_addr=(RTP_IP, port))
            except OSError:
                continue
            self.used_ports.add(port)
            st.leg = leg
            return port
        return None

    def reply(self, addr, hdrs, code, reason, body="", to_tag=None, cseq=None):
        to = hdrs["to"][0] + (f";tag={to_tag}" if to_tag and ";tag=" not in hdrs["to"][0] else "")
        lines = [f"SIP/2.0 {code} {reason}"] + [f"Via: {v}" for v in hdrs.get("via", [])] + \
                [f"Record-Route: {v}" for v in hdrs.get("record-route", [])] + \
                [f"From: {hdrs['from'][0]}", f"To: {to}", f"Call-ID: {hdrs['call-id'][0]}",
                 f"CSeq: {cseq or hdrs['cseq'][0]}", f"Contact: <sip:zcgw@{SIP_IP}:{SIP_PORT}>",
                 "Server: ZenConnect-MediaGW", "Allow: INVITE, ACK, BYE, CANCEL, OPTIONS"]
        if body:
            lines += ["Content-Type: application/sdp"]
        lines += [f"Content-Length: {len(body.encode())}", "", body]
        self.sip.sendto("\r\n".join(lines).encode(), addr)

    async def send_bye(self, st):
        for cid, d in list(self.dialogs.items()):
            if d["stream"] is not st:
                continue
            branch = "z9hG4bK" + "%x" % random.getrandbits(48)
            msg = (f"BYE {d['contact']} SIP/2.0\r\nVia: SIP/2.0/UDP {SIP_IP}:{SIP_PORT};branch={branch};rport\r\n"
                   f"Max-Forwards: 70\r\nFrom: {d['to']}\r\nTo: {d['from']}\r\nCall-ID: {cid}\r\nCSeq: 1 BYE\r\n"
                   f"Content-Length: 0\r\n\r\n")
            self.sip.sendto(msg.encode(), d["addr"])
            self.dialogs.pop(cid, None)


class SipProto(asyncio.DatagramProtocol):
    def __init__(self, gw):
        self.gw = gw

    def connection_made(self, transport):
        self.gw.sip = transport

    def datagram_received(self, data, addr):
        asyncio.ensure_future(self.gw.handle_sip(data, addr))


# ----------------------------------------------------------------------------- control API (tiny HTTP/1.1)
async def http_handler(gw, reader, writer):
    try:
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
        lines = head.decode().split("\r\n")
        method, path, _ = lines[0].split(" ", 2)
        hl = {k.lower(): v.strip() for k, _, v in (ln.partition(":") for ln in lines[1:] if ln)}
        body = await reader.readexactly(int(hl.get("content-length", "0") or 0))
        status, out = 404, {"error": "not found"}
        m = re.fullmatch(r"/streams/([0-9a-f-]{36})(/(pause|resume|stats))?", path)
        if path == "/healthz":
            status, out = 200, {"status": "ok", "streams": sum(1 for s in gw.streams.values() if not s.closed)}
        elif path == "/stats" and method == "GET":
            status, out = 200, {"streams": [gw.summary(s) for s in gw.streams.values()]}
        elif path == "/streams" and method == "POST":
            try:
                gw.register(json.loads(body))
                status, out = 201, {"ok": True}
            except (ValueError, KeyError) as e:
                status, out = 400, {"ok": False, "message": str(e)}
        elif m:
            st = gw.streams.get(m.group(1))
            action = m.group(3)
            if not st:
                status, out = 404, {"ok": False, "message": "no such stream"}
            elif method == "GET" and action == "stats":
                status, out = 200, gw.summary(st)
            elif method == "POST" and action == "pause":
                st.media_epoch += 1
                st.paused = True
                gw.send_json(st, {"type": "pause", "reason": (json.loads(body or b"{}").get("reason") or "pci")})
                status, out = 200, {"ok": True}
            elif method == "POST" and action == "resume":
                if st.paused:
                    st.paused, st.resumed = False, time.monotonic()
                gw.send_json(st, {"type": "resume"})
                status, out = 200, {"ok": True}
            elif method == "DELETE" and not action:
                await gw.hangup(st, "stopped")
                status, out = 200, {"ok": True, "stats": gw.summary(st)}
        data = json.dumps(out).encode()
        writer.write(f"HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {len(data)}\r\n"
                     f"Connection: close\r\n\r\n".encode() + data)
        await writer.drain()
    except Exception as e:  # noqa: BLE001
        log.warning("http error: %s", type(e).__name__)
    finally:
        writer.close()


async def main():
    gw = Gateway()
    loop = asyncio.get_running_loop()
    await loop.create_datagram_endpoint(lambda: SipProto(gw), local_addr=(SIP_IP, SIP_PORT))
    await asyncio.start_server(lambda r, w: http_handler(gw, r, w), "127.0.0.1", HTTP_PORT)
    log.info("media gateway: SIP %s:%d, RTP %s:%d-%d, control 127.0.0.1:%d, play-out cap %d ms",
             SIP_IP, SIP_PORT, RTP_IP, RTP_MIN, RTP_MAX, HTTP_PORT, PLAYOUT_MAX_MS)
    await asyncio.Event().wait()


if __name__ == "__main__":
    asyncio.run(main())
