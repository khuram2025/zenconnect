"""What still reaches the runtime around a pause, a resume and the end of a stream. The real control API and RTP handler, with
made-up frames and a fake websocket: no sockets.

Run: python -m unittest -v test_media_gateway   (needs websockets, as in the Dockerfile)
"""
import asyncio
import itertools
import json
import random
import struct
import unittest
from unittest import mock

import media_gateway as mg

SID = "11111111-2222-4333-8444-555555555555"
PEER = ("127.0.0.1", 21001)
SDP = "v=0\r\nc=IN IP4 127.0.0.1\r\nm=audio 21001 RTP/AVP 0\r\n"


class Reply:
    def write(self, data):
        self.data = data

    async def drain(self):
        pass

    def close(self):
        pass


class Runtime:
    def __init__(self):
        self.got = []

    async def send(self, msg):
        self.got.append("audio" if isinstance(msg, bytes) else json.loads(msg)["type"])

    async def close(self):
        pass


class Connecting(Runtime):
    """A websocket whose handshake ends when told to."""
    def __init__(self):
        super().__init__()
        self.asked, self.ready = asyncio.Event(), asyncio.Event()

    async def __aenter__(self):
        self.asked.set()
        await self.ready.wait()
        return self

    async def __aexit__(self, *_):
        pass

    def __aiter__(self):
        return self

    async def __anext__(self):
        await asyncio.sleep(0)
        raise StopAsyncIteration


class Boundary(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.gw = mg.Gateway()
        self.cfg = {"stream_id": SID, "call_id": "call", "tenant_id": "company", "mode": "listen", "legs": "agent", "sample_rate": 16000,
                    "url": "ws://runtime.invalid", "target": "agent-leg", "leg": "gateway-leg"}
        self.assertEqual((await self.request("POST", "/streams", self.cfg))[0], 201)
        self.st = self.gw.streams[SID]
        self.st.leg = mg.Leg(self.gw, self.st, "dialog", "L16", 96, 16000, PEER, 101)
        self.st.ws = self.runtime = Runtime()
        self.n = 0

    async def request(self, method, path, body=None):
        data, reader, reply = json.dumps(body or {}).encode(), asyncio.StreamReader(), Reply()
        reader.feed_data(f"{method} {path} HTTP/1.1\r\nContent-Length: {len(data)}\r\n\r\n".encode() + data)
        await mg.http_handler(self.gw, reader, reply)
        head, _, out = reply.data.partition(b"\r\n\r\n")
        return int(head.split()[1]), json.loads(out)

    def frames(self):
        """20 ms of audio and a key."""
        self.n += 1
        for pt, payload in ((96, b"\x32" * 640), (101, bytes([1, 0x80, 0, 160]))):
            self.st.leg.datagram_received(struct.pack("!BBHII", 0x80, pt, self.n, self.n * 320, 1) + payload, PEER)

    async def test_a_pause_and_a_resume(self):
        self.frames()
        await asyncio.sleep(0)
        await self.request("POST", f"/streams/{SID}/pause")
        self.frames()
        await asyncio.sleep(0)
        await self.request("POST", f"/streams/{SID}/resume")
        self.st.resumed -= 1  # a second later
        self.frames()
        await asyncio.sleep(0)
        self.assertEqual(self.runtime.got, ["audio", "dtmf", "pause", "resume", "audio", "dtmf"])
        self.assertEqual(self.st.stats["frames_to_ws"], 2)

    async def test_what_waited_is_not_sent_after_a_pause(self):
        self.frames()
        await asyncio.gather(self.request("POST", f"/streams/{SID}/pause"), self.request("POST", f"/streams/{SID}/resume"))
        self.st.resumed -= 1
        self.frames()
        await asyncio.sleep(0)
        self.assertEqual(self.runtime.got[-4:], ["pause", "resume", "audio", "dtmf"])
        self.frames()  # and when both come before the loop gets to the frame
        self.st.media_epoch += 1
        await asyncio.sleep(0)
        self.assertEqual(self.runtime.got[-4:], ["pause", "resume", "audio", "dtmf"])

    async def test_nothing_after_the_end(self):
        self.frames()
        end = asyncio.create_task(self.request("DELETE", f"/streams/{SID}"))
        while not self.st.closed:
            await asyncio.sleep(0)
        self.frames()
        self.assertEqual((await end)[0], 200)
        self.frames()
        await asyncio.sleep(0)
        self.assertEqual(self.runtime.got[-1], "stop")
        self.assertEqual(self.runtime.got.count("audio"), self.st.stats["frames_to_ws"])

    async def keys(self, *steps):
        """Packets of keys, as (event, over) or (event, over, source), pauses and resumes, and seconds that pass after a resume.
        How many keys the runtime got."""
        await self.asyncSetUp()
        for step in steps:
            if isinstance(step, float):
                self.st.resumed -= step
                continue
            if isinstance(step, str):
                await self.request("POST", f"/streams/{SID}/{step}")
                continue
            event, over, source = *step[:2], (*step, 1)[2]
            self.n += 1
            self.st.leg.datagram_received(struct.pack("!BBHII", 0x80, 101, self.n, event, source) + bytes([5, 0x8a if over else 10, 0, 160]), PEER)
        await asyncio.sleep(0)
        return self.runtime.got.count("dtmf")

    async def test_a_key_of_a_payment_is_never_sent(self):
        for what, steps, sent in (
                ("ends after the resume", ("pause", (100, False), "resume", (100, True), (100, True)), 0),
                ("held through the pause", ((100, False), "pause", "resume", (100, True)), 0),
                ("began before the pause and ended in it", ((100, False), "pause", (100, True), "resume", (100, True)), 0),
                ("an earlier one repeated later", ("pause", (100, True), (200, True), "resume", (100, True)), 0),
                ("the next one", ("pause", (100, False), "resume", 1.0, (100, True), (200, False), (200, True)), 1)):
            with self.subTest(what):
                self.assertEqual(await self.keys(*steps), sent)

    async def test_a_key_that_was_down_when_the_payment_ended(self):
        """FreeSWITCH sends it on when the caller lets go: the gateway sees it begin after the resume. Its length tells."""
        async def key(length, after):
            """A key of that length, released so many seconds after the resume."""
            await self.keys("pause", "resume", after)
            for over in (False, True):
                self.st.leg.datagram_received(struct.pack("!BBHII", 0x80, 101, 1, 900, 1)
                                              + bytes([5, 0x8a if over else 10]) + int((length if over else 0.02) * 8000).to_bytes(2, "big"), PEER)
            await asyncio.sleep(0)
            return self.runtime.got.count("dtmf")
        for length, after, sent in ((0.5, 0.27, 0), (5.0, 4.9, 0), (0.08, 0.01, 0), (0.1, 0.42, 1), (0.5, 0.82, 1), (5.0, 5.4, 1)):
            with self.subTest(length=length, after=after):
                self.assertEqual(await key(length, after), sent)
        self.assertEqual(await self.keys("resume", (100, True)), 1)  # nothing was paused

    async def pressed(self, *presses, lag=0.04, speed=1.0, part=65535, lose=0, rate=8000, gap=0.04, lose_end=0, lose_key=None, seq=0):
        """What the runtime gets of keys that the caller held from .. to (seconds after the resume), sent on as FreeSWITCH does:
        when the caller let go, one after another, in parts of so many units, and at speed times the length. rate: the caller's
        units a second. gap: from the last packet of a key to the first of one that waited for it. There is sound between keys
        that did not wait. Lost are the first packets of the last key (lose), the last ones of the first (lose_end) and a whole
        key (lose_key), with their time and their sequence numbers. seq: where those begin."""
        await self.asyncSetUp()
        self.n = seq
        begin, wire, resumed, got = 1000.0, 0.0, False, []
        with mock.patch.object(mg, "time", mock.Mock(monotonic=lambda: clock)):
            clock = begin - 100
            await self.request("POST", f"/streams/{SID}/pause")
            for down, up in presses:
                units, sent, stamp = int((up - down) * rate), 0, int(down * rate) + 10 ** 6
                start = max(wire + gap, begin + up + lag)
                for i in range(min(30, int((start - wire - gap) / 0.02)) if wire else 0, 0, -1):
                    at = start - gap - 0.02 * (i - 1)
                    if not resumed and at >= begin:
                        clock, resumed = begin, True
                        await self.request("POST", f"/streams/{SID}/resume")
                    clock = at
                    self.n += 1
                    self.st.leg.datagram_received(struct.pack("!BBHII", 0x80, 96, self.n % 65536, 1, 1) + b"\x32" * 640, PEER)
                wire = start
                before = self.runtime.got.count("dtmf")
                while sent < units:
                    size = min(units - sent, part)
                    n = int(size / 8000 * speed / 0.02)  # a packet every 20 ms
                    steps = [(wire + 0.02 * i, False, size * i // n) for i in range(1, n)]
                    wire += size / 8000 * speed
                    if sent + size == units:
                        steps += [(wire + i / 50, True, size) for i in range(3)]
                    # Drop only the first packets of the final key, without
                    # shortening the duration reported by the packets that remain.
                    skipped = lose if len(got) == len(presses) - 1 and sent == 0 else 0
                    ended = len(steps) - (lose_end if not got and sent + size == units else 0)
                    if len(got) == lose_key:
                        skipped = ended
                    self.n += skipped
                    for at, over, length in steps[skipped:ended]:
                        if not resumed and at >= begin:
                            clock, resumed = begin, True
                            await self.request("POST", f"/streams/{SID}/resume")
                        clock = at
                        self.n += 1
                        self.st.leg.datagram_received(struct.pack("!BBHII", 0x80, 101, self.n % 65536, stamp + sent, 1)
                                                      + bytes([5, 0x8a if over else 10]) + length.to_bytes(2, "big"), PEER)
                    self.n += len(steps) - ended
                    wire = steps[-1][0]
                    sent += size
                await asyncio.sleep(0)
                got.append(self.runtime.got.count("dtmf") - before)
        return got

    async def test_a_key_that_waited_for_another_one(self):
        for speed, lag in itertools.product((1.0, 0.5), (0.026, 0.067, 0.1)):
            for what, presses, sent in (
                    ("over before the resume, sent long after it", ((-2.2, -0.2), (-0.11, -0.03)), [0, 0]),
                    ("down at the resume, after a long one", ((-2.2, -0.2), (-0.1, 0.4)), [0, 0]),
                    ("three that wait", ((-3.3, -0.3), (-0.25, -0.17), (-0.13, -0.05), (-0.01, 0.07)), [0] * 4),
                    ("sixteen quick ones", [(-1.94 + 0.12 * i, -1.86 + 0.12 * i) for i in range(16)], [0] * 16),
                    ("new, after a long one that was down at the resume", ((-1.0, 0.3), (0.5, 0.6)), [0, 1]),
                    ("new, all sent before it", ((-1.0, -0.5), (1.5, 1.6)), [0, 1]),
                    ("new, a long and a quick one", ((0.4, 2.4), (2.5, 2.6)), [1, 1]),
                    ("new, but it waited for one of the payment: not known", ((-3.0, -0.1), (0.3, 0.4), (6.0, 6.1)), [0, 0, 1])):
                with self.subTest(what, speed=speed, lag=lag):
                    self.assertEqual(await self.pressed(*presses, speed=speed, lag=lag), sent)

    async def test_keys_in_quick_succession(self):
        """Each one may have waited for the one before: the first ones after the resume are lost, not all of them."""
        for speed, lag, start in itertools.product((0.5, 1.0), (0.026, 0.067), (0.0, 0.02, 0.035, 0.1, 0.3)):
            with self.subTest(speed=speed, lag=lag, start=start):
                got = await self.pressed(*[(start + 0.16 * i, start + 0.08 + 0.16 * i) for i in range(6)], speed=speed, lag=lag)
                lost = got.index(1)
                self.assertEqual(got, [0] * lost + [1] * (6 - lost))
                self.assertLessEqual(lost, 0 if start == 0.3 else 2)

    async def test_no_key_of_a_payment_in_any_order(self):
        """Presses at random before and after the resume: one that began before it never arrives, and the last one always does."""
        rnd = random.Random(1)
        for i in range(300):
            at, presses = -rnd.uniform(0.2, 6), []
            while at < 1:
                length = rnd.choice((0.05, 0.08, 0.12, 0.3, 1.0, 2.0))
                presses.append((at, at + length))
                at += length + rnd.choice((0.03, 0.08, 0.2, 0.6))
            presses.append((at + 12, at + 12.1))
            rate = rnd.choice((8000, 8000, 16000, 48000))
            with self.subTest(i, presses=presses, rate=rate):
                got = await self.pressed(*presses, speed=rnd.choice((0.5, 1.0)), lag=rnd.uniform(0.026, 0.1), rate=rate,
                                         gap=rnd.choice((0.04, 0.14, 0.22)))
                self.assertEqual([p for p, n in zip(presses, got) if n and p[0] < 0], [])
                if rate == 8000:
                    self.assertEqual((got[-1], max(got)), (1, 1))

    async def test_missing_start_of_key_after_payment(self):
        for speed, lag in itertools.product((0.5, 1.0), (0.026, 0.067)):
            for name, presses, sent in (
                    ("held", ((-0.01, 0.49),), [0]),
                    ("queued", ((-1.06, -0.06), (-0.01, 0.49)), [0, 0]),
                    ("fresh", ((0.3, 0.8),), [1]),
                    ("clear of queue", ((-1.06, -0.06), (2.0, 2.5)), [0, 1])):
                with self.subTest(name=name, speed=speed, lag=lag):
                    self.assertEqual(await self.pressed(*presses, speed=speed, lag=lag, lose=8), sent)

    async def test_lost_packets_and_a_stall(self):
        """The end of a key of the payment is lost, or the whole next one, and one that waited comes late: it is not a new one."""
        for gap, end, start, speed, seq in itertools.product((0.04, 0.14, 0.22), (0, 1, 3, 8, 12, 20), (0, 3), (0.5, 1.0), (0, 65489)):
            with self.subTest(gap=gap, end=end, start=start, speed=speed, seq=seq):
                presses = ((-1.06, -0.06), (-0.01, 0.49), (4, 4.12))[:2 if start else 3]
                got = await self.pressed(*presses, gap=gap, lose_end=end, lose=start, speed=speed, seq=seq)
                self.assertEqual(got, [0, 0, 1][:len(presses)])
        for gap, length in itertools.product((0.04, 0.1), (0.08, 0.5, 0.9)):
            with self.subTest(gap=gap, length=length):
                got = await self.pressed((-2.1, -1.1), (-1.05, -1.05 + length), (-0.12, 0.08), (4, 4.1), gap=gap, lose_key=1)
                self.assertEqual(got, [0, 0, 0, 1])

    async def test_sound_after_a_lost_end_is_not_counted_as_lost(self):
        """A new key soon after a key of the payment whose end was lost: 0.3 s later it is sent, like after any other key."""
        for end in (0, 3, 8):
            with self.subTest(end=end):
                self.assertEqual(await self.pressed((-0.6, -0.1), (0.75, 0.85), lose_end=end), [0, 1])

    async def test_event_clock_offers(self):
        for pts, mappings, event, rate in (
                ("96 101", "a=rtpmap:101 telephone-event/8000\r\n", 101, 8000),
                ("96 102", "a=rtpmap:102 telephone-event/16000\r\n", 102, 16000),
                ("96 102 101", "a=rtpmap:102 telephone-event/16000\r\na=rtpmap:101 telephone-event/8000\r\n", 101, 8000),
                ("96", "a=rtpmap:101 telephone-event/8000\r\n", None, 8000),
                ("96 103", "a=rtpmap:103 telephone-event/48000\r\n", None, 8000),
                ("96", "m=audio 0 RTP/AVP 101\r\na=rtpmap:101 telephone-event/8000\r\n", None, 8000)):
            with self.subTest(pts=pts, clock=rate, event=event):
                await self.asyncSetUp()
                self.st.ws = self.st.leg = None
                self.gw.sip, self.gw.run_ws = mock.Mock(), mock.AsyncMock()

                async def opened(st, cid, choice, remote, dtmf_pt):
                    st.leg = mg.Leg(self.gw, st, cid, *choice, remote, dtmf_pt)
                    st.leg.playout = mock.AsyncMock()
                    return 22000

                self.gw.open_rtp = opened
                offer = ("v=0\r\nc=IN IP4 127.0.0.1\r\nm=audio 21001 RTP/AVP "
                         + pts + "\r\na=rtpmap:96 L16/16000\r\n" + mappings)
                await self.sip("INVITE", offer)
                await asyncio.sleep(0)
                self.assertEqual(self.answers()[-1], "SIP/2.0 200 OK")
                answer = self.gw.dialogs["dialog"]["sdp"]
                self.assertEqual(self.st.leg.dtmf_pt, event)
                if event is None:
                    self.assertNotIn("telephone-event", answer)
                    continue
                self.assertIn(f"a=rtpmap:{event} telephone-event/{rate}\r\n", answer)
                # A press of 2 s that starts 300 ms after the resume, and one that starts before it: sent as FreeSWITCH does,
                # in the caller's units (8000 a second) but at the stream's pace, so in half the time at 16000 Hz.
                with mock.patch.object(self.gw, "send_json") as send:
                    with mock.patch.object(mg, "time", mock.Mock(monotonic=lambda: clock)):
                        for i, start in enumerate((0.3, -1.9)):
                            self.st.resumed = 10 + i * 9
                            for n in range(rate // 50, 16001, rate // 50):
                                clock = self.st.resumed + start + 2.04 + n / rate
                                packet = struct.pack("!BBHIIBBH", 128, event, n, i + 1, 1, 5, 138 if n == 16000 else 10, n)
                                self.st.leg.datagram_received(packet, PEER)
                            self.assertEqual(send.call_count, 1)

    async def test_a_key_in_parts(self):
        for presses, sent in ((((-5.0, 5.0),), [0]), (((-0.1, 9.0),), [0]), (((0.3, 10.3),), [1]), (((0.3, 20.0), (20.2, 20.3)), [1, 1])):
            with self.subTest(presses=presses):
                self.assertEqual(await self.pressed(*presses), sent)

    async def test_extended_audio_payload(self):
        pcm = b"\x32" * 640
        csrc = struct.pack("!I", 27)
        ext = struct.pack("!HH", 0xBEDE, 1) + b"\x10\x11\x00\x00"
        padding = b"\x00\x00\x00\x04"
        with mock.patch.object(self.gw, "send_audio") as send:
            for flags, header, tail in ((0, b"", b""), (1, csrc, b""), (16, ext, b""),
                                        (32, b"", padding), (49, csrc + ext, padding)):
                with self.subTest(flags=flags):
                    send.reset_mock()
                    frame = struct.pack("!BBHII", 128 | flags, 96, 1, 80, 1)
                    self.st.leg.datagram_received(frame + header + pcm + tail, PEER)
                    send.assert_called_once_with(self.st, pcm)

    async def test_extended_keypad_payload(self):
        ext = struct.pack("!HH", 0xBEDE, 1) + b"\x10\x11\x00\x00"
        event = bytes([5, 0x8a, 0, 160])
        with mock.patch.object(self.gw, "send_json") as send:
            for seq in (1, 2, 3):
                frame = struct.pack("!BBHII", 0x91, 101, seq, 80, 1) + struct.pack("!I", 27)
                self.st.leg.datagram_received(frame + ext + event, PEER)
            send.assert_called_once_with(self.st, {"type": "dtmf", "digit": "5"})

    async def test_extended_keypad_during_pause(self):
        ext = struct.pack("!HH", 0xBEDE, 1) + b"\x10\x11\x00\x00"
        with mock.patch.object(self.gw, "send_json") as send:
            self.st.paused = True
            self.st.leg.datagram_received(struct.pack("!BBHII", 0x90, 101, 1, 80, 1) + ext + bytes([5, 10, 0, 160]), PEER)
            self.st.paused = False
            self.st.leg.datagram_received(struct.pack("!BBHII", 0x80, 101, 2, 80, 1) + bytes([5, 138, 1, 64]), PEER)
            send.assert_not_called()

    async def test_a_key_is_sent_once(self):
        self.assertEqual(await self.keys((100, False), (100, True), (100, True), (200, True), (100, True)), 2)
        self.assertEqual(await self.keys((100, True, 1), (100, True, 2)), 2)  # another source, the same time
        presses = [(1000 + 100 * i, over) for i in range(200) for over in (False, True, True)]
        self.assertEqual(await self.keys(*presses), 200)
        self.assertLessEqual(len(self.st.leg.dtmf_events), 128)

    def dialog(self):
        self.gw.sip = mock.Mock()
        self.gw.dialogs["dialog"] = {"stream": self.st, "leg": self.st.leg, "contact": "sip:peer", "to": "t", "from": "f", "addr": PEER,
                                     "hdrs": {"to": ["t"], "from": ["f"], "call-id": ["dialog"], "cseq": ["1 INVITE"]}}

    def sip(self, method, body="", dialog="dialog", branch="one", cseq=2):
        return self.gw.handle_sip(f"{method} sip:zcgw-{SID}@local SIP/2.0\r\nVia: SIP/2.0/UDP local;branch=z9hG4bK{branch}\r\nFrom: f\r\nTo: t\r\n"
                                  f"Contact: <sip:peer>\r\nCall-ID: {dialog}\r\nCSeq: {cseq} {method}\r\n\r\n{body}".encode(), (mg.SIP_IP, mg.FS_PORT))

    def answers(self):
        return [c.args[0].decode().split("\r\n")[0] for c in self.gw.sip.sendto.call_args_list]

    async def test_freeswitch_hangs_up(self):
        self.dialog()
        self.frames()
        end = asyncio.gather(self.sip("BYE"), self.request("DELETE", f"/streams/{SID}"))
        await asyncio.sleep(0.01)
        self.frames()
        await end
        self.assertEqual(self.runtime.got, ["audio", "dtmf", "stop"])  # what came before it, and one end
        self.assertFalse([a for a in self.answers() if a.startswith("BYE")])
        self.assertEqual(self.gw.dialogs, {})

    async def test_the_leg_ends_whatever_the_runtime_does(self):
        self.dialog()
        self.runtime.close = mock.AsyncMock(side_effect=OSError)
        self.assertEqual((await self.request("DELETE", f"/streams/{SID}"))[0], 200)
        self.assertEqual((self.answers(), self.gw.dialogs), (["BYE sip:peer SIP/2.0"], {}))

    async def test_the_runtime_answers_late(self):
        for what, got in (("", ["start"]), ("pause", ["start", "pause"]), ("end", [])):
            with self.subTest(what=what):
                await self.asyncSetUp()
                self.st.ws, ws = None, Connecting()
                with mock.patch.object(mg.websockets, "connect", return_value=ws, create=True):
                    run = asyncio.create_task(self.gw.run_ws(self.st))
                    await ws.asked.wait()
                    if what:
                        await self.request("DELETE" if what == "end" else "POST", f"/streams/{SID}" + ("/pause" if what == "pause" else ""))
                    ws.ready.set()
                    await run
                self.assertEqual(ws.got[:len(got) or 1], got)

    async def test_an_invite_while_its_port_is_opened(self):
        """Repeated, for the same stream in another dialog, and withdrawn: one leg at most."""
        ok, trying, gone = "SIP/2.0 200 OK", "SIP/2.0 100 Trying", "SIP/2.0 487 Request Terminated"
        for what, answer, up in (
                (("INVITE", SDP), [trying], True),
                (("INVITE", SDP, "other"), ["SIP/2.0 404 Not Found"], True),
                (("INVITE", SDP, "dialog", "two"), ["SIP/2.0 491 Request Pending"], True),
                (("CANCEL",), [ok, gone], False),
                (("CANCEL", "", "dialog", "two"), ["SIP/2.0 481 Call/Transaction Does Not Exist"], True),
                (("CANCEL", "", "dialog", "one", 3), ["SIP/2.0 481 Call/Transaction Does Not Exist"], True)):
            with self.subTest(what=what):
                await self.asyncSetUp()
                self.st.ws = self.st.leg = None
                self.gw.sip, self.gw.run_ws, bound, go = mock.Mock(), mock.AsyncMock(), [], asyncio.Event()

                async def opened(st, *_):
                    await go.wait()
                    st.leg = mg.Leg(self.gw, st, "dialog", "PCMU", 0, 8000, PEER, None)
                    st.leg.playout, st.leg.transport = mock.AsyncMock(), mock.Mock()
                    st.leg.transport.get_extra_info.return_value = ("127.0.0.1", 22000 + len(bound))
                    self.gw.used_ports.add(22000 + len(bound))
                    bound.append(st.leg.transport)
                    return 22000
                self.gw.open_rtp = opened
                first = asyncio.create_task(self.sip("INVITE", SDP))
                await asyncio.sleep(0)
                await asyncio.wait_for(self.sip(*what), 1)
                self.assertEqual(self.answers(), [trying, *answer])
                go.set()
                await first
                await asyncio.sleep(0)
                self.assertEqual(self.answers()[-1], ok if up else gone)
                self.assertEqual((len(bound), self.gw.run_ws.call_count, len(self.gw.used_ports), len(self.gw.dialogs), self.st.closed),
                                 (1, 1, 1, 1, False) if up else (1, 0, 0, 0, True))
                self.assertEqual(self.gw.pending_invites, {})
                if up:  # answered: only a BYE ends it now
                    await self.sip("CANCEL")
                    self.assertEqual((self.answers()[-1], self.st.closed, len(self.gw.dialogs)), (ok, False, 1))

    async def test_an_invite_for_a_stream_that_has_ended(self):
        for late in (True, False):  # it comes after the end; the end comes while the port is opened
            with self.subTest(late=late):
                await self.asyncSetUp()
                self.st.ws = self.st.leg = None
                self.gw.sip, transport = mock.Mock(), mock.Mock()
                transport.get_extra_info.return_value = ("127.0.0.1", 22000)

                async def opened(st, *_):
                    self.gw.cleanup(st)
                    st.leg = mg.Leg(self.gw, st, "dialog", "PCMU", 0, 8000, PEER, None)
                    st.leg.transport = transport
                    self.gw.used_ports.add(22000)
                    return 22000
                self.gw.open_rtp, self.gw.run_ws = mock.AsyncMock(side_effect=opened), mock.AsyncMock()
                if late:
                    await self.gw.hangup(self.st, "stopped")
                await self.sip("INVITE", SDP)
                self.assertEqual(self.answers()[-1], "SIP/2.0 404 Not Found")
                self.assertEqual((self.gw.used_ports, self.gw.dialogs, self.gw.run_ws.await_count), (set(), {}, 0))
                self.assertEqual((self.gw.open_rtp.await_count, transport.close.call_count), (0, 0) if late else (1, 1))

    async def test_pbx_control_finds_its_streams_again(self):
        row, = (await self.request("GET", "/stats"))[1]["streams"]
        self.assertEqual({k: row[k] for k in ("stream_id", "call_id", "tenant_id", "target", "leg")},
                         {k: self.cfg[k] for k in ("stream_id", "call_id", "tenant_id", "target", "leg")})


if __name__ == "__main__":
    unittest.main()
