"""Unit tests for ACD queue parity in pbx-control (ADR 0005 section 12), with a fake event socket and fake
NATS: ring_all legs with one winner, queue prompts over the hold music, the recording opt-out key and the
recording refusals. Synthetic calls only; no FreeSWITCH, no network.

Run: python -m unittest -v test_queue_parity   (needs nats-py, as in the Dockerfile)
"""
import asyncio
import os
import re
import struct
import tempfile
import unittest
from pathlib import Path

TMP = tempfile.mkdtemp(prefix="zc-pbx-test-")
os.environ["ZEN_DIR"] = TMP
os.environ["QUEUE_MEDIA_DELAY_S"] = "0"

import pbx_control as pc  # noqa: E402

TID = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"
CALL = "6c0c1e0e-1b8a-4b4a-9b8b-1b7d6a4c2f10"


def wav(path, seconds):
    """A silent 8 kHz 16-bit mono WAV of the given length."""
    data = b"\0\0" * int(8000 * seconds)
    fmt = struct.pack("<HHIIHH", 1, 1, 8000, 16000, 2, 16)
    body = b"WAVE" + b"fmt " + struct.pack("<I", len(fmt)) + fmt + b"data" + struct.pack("<I", len(data)) + data
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"RIFF" + struct.pack("<I", len(body)) + body)


class FakeEsl:
    def __init__(self):
        self.cmds, self.vars, self.jobs = [], {CALL: {"zc_tenant_id": TID, "caller_id_number": "+15550100"}}, {}

    async def api(self, cmd):
        self.cmds.append(cmd)
        parts = cmd.split(" ")
        if parts[0] == "uuid_buglist":
            call = self.vars.get(parts[1], {})
            path = call.get("zen_recording")
            active = path and call.get("zc_rec_state") != "stopped"
            body = f"<media-bug><function>session_record</function><target>{path}</target></media-bug>" if active else ""
            return f"<media-bugs>{body}</media-bugs>"
        if parts[0] == "uuid_getvar":
            return self.vars.get(parts[1], {}).get(parts[2], "_undef_")
        if parts[0] == "uuid_setvar":
            if len(parts) > 3:
                self.vars.setdefault(parts[1], {})[parts[2]] = " ".join(parts[3:])
            else:
                self.vars.get(parts[1], {}).pop(parts[2], None)
            return "+OK"
        if parts[0] == "eval":  # commands in ${...}, one after the other
            return "".join([await self.api(c) for c in re.findall(r"\$\{(\w+)\((.*?)\)\}", cmd) for c in [f"{c[0]} {c[1]}"]])
        return "+OK"

    async def bgapi(self, cmd):
        self.cmds.append("bgapi " + cmd)
        fut = asyncio.get_running_loop().create_future()
        leg = cmd.split("origination_uuid=")[1].split(",")[0] if "origination_uuid=" in cmd else ""
        if "zc_agent_offer=" in cmd:
            offer = cmd.split("zc_agent_offer=")[1].split(",")[0]
            leg = str(pc.uuid.uuid4())
            await self.ctl.on_event({"Event-Name": "CHANNEL_CREATE", "Unique-ID": leg,
                                     "variable_zc_agent_offer": offer, "variable_zc_tenant_id": TID})
        self.jobs[leg] = fut
        return fut

    def sent(self, prefix):
        return [c for c in self.cmds if c.startswith(prefix)]


class FakeJs:
    def __init__(self):
        self.events = []

    async def publish(self, subject, body, **_):
        import json
        self.events.append((subject, json.loads(body)))


def pin_paths(test):
    """Point pbx_control's import-time paths at this file's TMP for one test. Another test module (feature codes,
    CSAT) may import pbx_control first with its own ZEN_DIR, so the module constants cannot be trusted."""
    from unittest import mock
    for name, value in (
        ("QUEUE_PROMPT_DIRS", ((Path(TMP) / "queue" / "prompts", "/etc/freeswitch/zen/queue/prompts"),
                               (Path(TMP) / "ivr" / "prompts", "/etc/freeswitch/zen/ivr/prompts"))),
        ("QUEUE_MEDIA_DELAY", 0.0),
        ("DENIED_DIR", Path(tempfile.mkdtemp(dir=TMP)) / "no-recording"),
    ):
        p = mock.patch.object(pc, name, value)
        p.start()
        test.addCleanup(p.stop)


class Base(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        pin_paths(self)
        self.js = FakeJs()
        self.ctl = pc.Control(None, self.js)
        self.esl = FakeEsl()
        self.ctl.esl = self.esl
        self.esl.ctl = self.ctl

        async def no_gateway(*_):  # never the one of this machine
            raise ConnectionRefusedError
        self.ctl.gw = no_gateway
        self.ctl.tenants = {TID: "acme.test"}
        self.ctl.domain = lambda tid: "acme.test" if tid == TID else None
        pc.STATE["esl"] = True

    def events(self, kind):
        return [d["data"] for s, d in self.js.events if s.endswith(".call." + kind)]

    def legs(self):
        return {lid: leg for lid, leg in self.ctl.agent_legs.items()}

    async def ev(self, name, uid, **extra):
        e = {"Event-Name": name, "Unique-ID": uid}
        e.update(extra)
        await self.ctl.on_event(e)
        job = self.esl.jobs.get(uid)
        if job and not job.done():
            if name == "CHANNEL_ANSWER":
                job.set_result("+OK " + uid)
            if name == "CHANNEL_HANGUP_COMPLETE":
                job.set_result("-ERR " + extra.get("Hangup-Cause", "NORMAL_CLEARING"))
        for _ in range(8):
            await asyncio.sleep(0)


class RingAll(Base):
    async def start_round(self):
        rep = await self.ctl.bridge(TID, {
            "call_id": CALL, "contact_id": "k1", "queue_id": "q1", "attempt": 4, "ring_timeout_seconds": 30,
            "caller_id_name": "[support] +15550100",
            "targets": [{"type": "extension", "value": "1002", "attempt": 4},
                        {"type": "extension", "value": "1003", "attempt": 5},
                        {"type": "extension", "value": "1001", "attempt": 6}]})
        self.assertEqual(rep, {"ok": True, "legs": 3})
        by_ext = {leg["extension"]: lid for lid, leg in self.legs().items()}
        self.assertEqual(sorted(by_ext), ["1001", "1002", "1003"])
        return by_ext

    async def test_consult_bridge_does_not_add_the_queue_as_an_extension(self):
        call = pc.Call(TID, "internal")
        call.app_answered = True
        call.add_ext("2443")
        self.ctl.calls[CALL] = call
        await self.ev("CHANNEL_BRIDGE", "target", **{
            "Bridge-A-Unique-ID": "target", "Bridge-B-Unique-ID": CALL,
            "Other-Leg-Destination-Number": "8007", "variable_dialed_user": "1004",
            "variable_dialed_domain": "acme.test"})
        self.assertEqual(call.extensions, ["2443", "1004"])
        self.assertEqual(self.ctl.bridged_to[CALL], "target")
        self.assertEqual(call.consult_leg, "target")
        self.assertIsNone(call.answered_by)

    async def test_fast_pickup_keeps_recording_policy_context(self):
        call = pc.Call(TID, "internal")
        call.add_ext("1002")
        self.ctl.calls[CALL] = call
        by_ext = await self.start_round()
        await self.ev("CHANNEL_ANSWER", by_ext["1003"])
        event, = self.events("bridged")
        self.assertEqual(event["direction"], "internal")
        self.assertEqual(event["extensions"], ["1002", "1003"])
        call.add_ext("1004")
        self.assertNotIn("1004", event["extensions"])
        await self.ev("CHANNEL_HANGUP_COMPLETE", by_ext["1002"])
        self.assertEqual(self.events("agent_released"), [])
        await self.ev("CHANNEL_HANGUP_COMPLETE", by_ext["1003"])
        release, = self.events("agent_released")
        self.assertEqual(release["contact_id"], "k1")
        self.assertEqual(release["extension"], "1003")
        self.assertIs(self.ctl.calls[CALL], call)

    async def test_all_legs_ring_at_once_and_first_answer_wins(self):
        by_ext = await self.start_round()
        originates = self.esl.sent("bgapi originate")
        self.assertEqual(len(originates), 3)
        self.assertTrue(all("originate_timeout=30" in c for c in originates))
        self.assertTrue(any("user/1003@acme.test" in c for c in originates))
        # 1003 answers first, then 1001 a moment later.
        await self.ev("CHANNEL_ANSWER", by_ext["1003"])
        await self.ev("CHANNEL_ANSWER", by_ext["1001"])
        bridges = self.esl.sent("uuid_bridge")
        self.assertEqual(bridges, [f"uuid_bridge {CALL} {by_ext['1003']}"])
        kills = self.esl.sent("uuid_kill")
        self.assertIn(f"uuid_kill {by_ext['1002']} LOSE_RACE", kills)
        self.assertIn(f"uuid_kill {by_ext['1001']} LOSE_RACE", kills)
        bridged = self.events("bridged")
        self.assertEqual(len(bridged), 1)
        self.assertEqual((bridged[0]["extension"], bridged[0]["attempt"]), ("1003", 5))
        # The dropped legs hang up: no bridge_failed for them (they lost the race, nothing failed).
        await self.ev("CHANNEL_HANGUP_COMPLETE", by_ext["1002"], **{"Hangup-Cause": "LOSE_RACE"})
        await self.ev("CHANNEL_HANGUP_COMPLETE", by_ext["1001"], **{"Hangup-Cause": "LOSE_RACE"})
        self.assertEqual(self.events("bridge_failed"), [])

    async def test_one_leg_fails_on_its_own(self):
        by_ext = await self.start_round()
        await self.ev("CHANNEL_HANGUP_COMPLETE", by_ext["1002"], **{"Hangup-Cause": "CALL_REJECTED"})
        failed = self.events("bridge_failed")
        self.assertEqual(len(failed), 1)
        self.assertEqual((failed[0]["extension"], failed[0]["attempt"], failed[0]["cause"]), ("1002", 4, "rejected"))
        # An originate that fails at once (phone not registered) reports that leg only.
        self.esl.jobs[by_ext["1001"]].set_result("-ERR USER_NOT_REGISTERED")
        for _ in range(5):
            await asyncio.sleep(0)
        failed = self.events("bridge_failed")
        self.assertEqual(len(failed), 2)
        self.assertEqual((failed[1]["extension"], failed[1]["attempt"], failed[1]["cause"]), ("1001", 6, "unregistered"))
        # 1003 still rings and can answer.
        await self.ev("CHANNEL_ANSWER", by_ext["1003"])
        self.assertEqual(len(self.events("bridged")), 1)

    async def test_cancel_round_by_first_attempt(self):
        by_ext = await self.start_round()
        rep = await self.ctl.cancel_bridge(TID, {"call_id": CALL, "contact_id": "k1", "attempt": 4})
        self.assertEqual(rep, {"ok": True, "cancelled": 3})
        for lid in by_ext.values():
            await self.ev("CHANNEL_HANGUP_COMPLETE", lid, **{"Hangup-Cause": "ORIGINATOR_CANCEL"})
        self.assertEqual(self.events("bridge_failed"), [])

    async def test_caller_hangs_up_while_agents_ring(self):
        by_ext = await self.start_round()
        self.ctl.calls.clear()
        await self.ev("CHANNEL_HANGUP_COMPLETE", CALL)
        for _ in range(5):
            await asyncio.sleep(0)
        kills = self.esl.sent("uuid_kill")
        for lid in by_ext.values():
            self.assertIn(f"uuid_kill {lid} ORIGINATOR_CANCEL", kills)

    async def test_stale_device_does_not_block_other_registered_phone(self):
        by_ext = await self.start_round()
        stale = by_ext["1002"]
        leg = self.ctl.agent_legs[stale]
        for cmd in self.esl.sent("bgapi originate"):
            self.assertNotIn("origination_uuid=", cmd)
            self.assertIn("process_cdr=false,", cmd)  # the caller's leg is the only call record
        actual = str(pc.uuid.uuid4())
        info = {"variable_zc_agent_offer": leg["offer"], "variable_zc_tenant_id": TID}
        await self.ev("CHANNEL_PROGRESS", actual, **info)
        await self.ctl.on_event({"Event-Name": "CHANNEL_HANGUP_COMPLETE", "Unique-ID": stale,
                                 "Hangup-Cause": "NORMAL_TEMPORARY_FAILURE", **info})
        await asyncio.sleep(0)
        self.assertFalse(self.events("bridge_failed"))
        await self.ev("CHANNEL_ANSWER", actual, **info)
        self.assertFalse(self.esl.sent("uuid_bridge"))
        self.esl.jobs[stale].set_result("+OK " + actual)
        for _ in range(8):
            await asyncio.sleep(0)
        self.assertEqual(self.esl.sent("uuid_bridge"), [f"uuid_bridge {CALL} {actual}"])
        self.assertEqual(len(self.events("bridged")), 1)
        self.assertFalse(self.events("bridge_failed"))

    async def test_offer_to_one_agent_writes_no_call_record(self):
        offer = asyncio.create_task(self.ctl.bridge(TID, {
            "call_id": CALL, "contact_id": "k1", "queue_id": "q1", "attempt": 1, "ring_timeout_seconds": 20,
            "target": {"type": "extension", "value": "1002"}}))
        while not self.legs():
            await asyncio.sleep(0)
        cmd, = self.esl.sent("bgapi originate")
        self.assertIn("process_cdr=false,", cmd)
        leg, = self.legs()
        await self.ev("CHANNEL_HANGUP_COMPLETE", leg, **{"Hangup-Cause": "NO_ANSWER"})
        self.assertEqual((await offer)["ok"], False)
        self.assertFalse(self.esl.sent(f"uuid_setvar {CALL} process_cdr"))  # the caller's own record stays

    async def test_cancelled_offer_cannot_bridge_a_late_answer(self):
        by_ext = await self.start_round()
        await self.ctl.cancel_agent_legs(CALL)
        await self.ev("CHANNEL_ANSWER", by_ext["1002"])
        self.assertFalse(self.esl.sent("uuid_bridge"))
        self.assertFalse(self.events("bridge_failed"))

    async def test_duplicate_events_and_wrong_tenant(self):
        by_ext = await self.start_round()
        first = by_ext["1002"]
        alien = str(pc.uuid.uuid4())
        await self.ev("CHANNEL_PROGRESS", alien, variable_zc_agent_offer=self.ctl.agent_legs[first]["offer"],
                      variable_zc_tenant_id="other")
        self.assertNotIn(alien, self.ctl.agent_legs)
        await self.ev("CHANNEL_ANSWER", first)
        await self.ev("CHANNEL_ANSWER", first)
        self.assertEqual(len(self.esl.sent("uuid_bridge")), 1)

    async def test_bad_targets(self):
        for targets in ([], [{"type": "extension", "value": "1001"}, {"type": "extension", "value": "1001"}],
                        [{"type": "voicemail", "value": "1001"}], ["1001"]):
            rep = await self.ctl.bridge(TID, {"call_id": CALL, "contact_id": "k9", "attempt": 1, "targets": targets})
            self.assertEqual(rep.get("code"), "invalid", targets)


class QueueMedia(Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        root = Path(TMP) / "queue" / "prompts" / TID
        wav(root / "en" / "support-intro.wav", 0.2)
        wav(root / "en" / "support-comfort.wav", 0.1)
        wav(root / "ar" / "support-intro.wav", 0.2)

    async def test_intro_then_comfort_over_hold_music(self):
        rep = await self.ctl.queue_media(TID, CALL, {"ok": True, "media": {
            "intro_prompt": "support-intro", "comfort_prompt": "support-comfort", "comfort_interval_seconds": 0,
            "languages": ["ar", "en"], "recording": "policy"}})
        self.assertEqual(rep, {"ok": True})
        await asyncio.sleep(0.6)
        displaced = self.esl.sent("uuid_broadcast")
        # The intro in Arabic (the caller's language); the comfort prompt has no Arabic copy: English.
        self.assertEqual(displaced, [
            f"uuid_broadcast {CALL} playback::/etc/freeswitch/zen/queue/prompts/{TID}/ar/support-intro.wav aleg",
            f"uuid_broadcast {CALL} playback::/etc/freeswitch/zen/queue/prompts/{TID}/en/support-comfort.wav aleg",
        ])
        self.assertEqual(self.esl.vars[CALL]["zc_queue_recording"], "policy_waiting")

    async def test_prompts_stop_when_an_agent_answers(self):
        await self.ctl.queue_media(TID, CALL, {"media": {"intro_prompt": "support-intro", "comfort_prompt": "support-comfort",
                                                          "comfort_interval_seconds": 1, "languages": ["en"]}})
        await asyncio.sleep(0.05)  # the intro is playing
        rep = await self.ctl.bridge(TID, {"call_id": CALL, "contact_id": "k1", "attempt": 1, "targets": [
            {"type": "extension", "value": "1001", "attempt": 1}]})
        self.assertTrue(rep["ok"])
        leg = next(iter(self.ctl.agent_legs))
        await self.ev("CHANNEL_ANSWER", leg)
        stops = self.esl.sent(f"uuid_break {CALL}")
        self.assertEqual(len(stops), 1)
        self.assertNotIn(CALL, self.ctl.qmedia)
        await asyncio.sleep(1.4)
        self.assertEqual(len(self.esl.sent(f"uuid_broadcast {CALL} playback::")), 1, "comfort prompt after the answer")

    async def test_missing_recording_is_skipped(self):
        await self.ctl.queue_media(TID, CALL, {"media": {"intro_prompt": "nope", "languages": ["en"]}})
        await asyncio.sleep(0.05)
        self.assertEqual(self.esl.sent("uuid_broadcast"), [])


class Recording(Base):
    async def test_opt_out_key_refuses_recording(self):
        await self.ctl.queue_media(TID, CALL, {"media": {"recording": "opt_out", "opt_out_digit": "3"}})
        await self.ev("DTMF", CALL, **{"DTMF-Digit": "5"})
        self.assertNotIn("zc_rec_optout", self.esl.vars[CALL])
        await self.ev("DTMF", CALL, **{"DTMF-Digit": "3"})
        self.assertEqual(self.esl.vars[CALL]["zc_rec_optout"], "true")
        rep = await self.ctl.recording(TID, {"call_id": CALL, "action": "start"})
        self.assertEqual(rep["code"], "caller_opted_out")
        self.assertEqual(self.esl.sent("uuid_record"), [])

    async def test_key_ignored_without_opt_out_or_after_answer(self):
        await self.ctl.queue_media(TID, CALL, {"media": {"recording": "policy", "opt_out_digit": "3"}})
        await self.ev("DTMF", CALL, **{"DTMF-Digit": "3"})
        self.assertNotIn("zc_rec_optout", self.esl.vars[CALL])
        await self.ctl.queue_media(TID, CALL, {"media": {"recording": "opt_out", "opt_out_digit": "3"}})
        await self.ctl.stop_queue_media(CALL)  # an agent answered
        await self.ev("DTMF", CALL, **{"DTMF-Digit": "3"})
        self.assertNotIn("zc_rec_optout", self.esl.vars[CALL])

    async def test_queue_with_recording_off(self):
        await self.ctl.queue_media(TID, CALL, {"media": {"recording": "off"}})
        rep = await self.ctl.recording(TID, {"call_id": CALL, "action": "start", "reason": "on_demand"})
        self.assertEqual(rep["code"], "queue_no_record")

    async def test_policy_queue_records(self):
        await self.ctl.queue_media(TID, CALL, {"media": {"recording": "policy"}})
        rep = await self.ctl.recording(TID, {"call_id": CALL, "action": "start"})
        self.assertTrue(rep["ok"], rep)
        self.assertEqual(len(self.esl.sent("uuid_record")), 1)

    async def test_queue_media_command_moves_rules(self):
        # call.cmd.queue_media (the ACD moved the caller to another queue)
        rep = await self.ctl.cmd_queue_media(TID, {"call_id": CALL, "contact_id": "k1", "queue_id": "q2",
                                                   "media": {"recording": "off"}})
        self.assertEqual(rep, {"ok": True})
        self.assertEqual(self.esl.vars[CALL]["zc_queue_recording"], "off")
        rep = await self.ctl.cmd_queue_media("00000000-0000-4000-8000-000000000000", {"call_id": CALL, "media": {}})
        self.assertEqual(rep["code"], "tenant_mismatch")


class Wav(unittest.TestCase):
    def test_wav_seconds(self):
        p = Path(TMP) / "len.wav"
        wav(p, 1.5)
        self.assertAlmostEqual(pc.wav_seconds(p), 1.5, places=2)
        p.write_bytes(b"not a wav")
        self.assertEqual(pc.wav_seconds(p), 10.0)


if __name__ == "__main__":
    unittest.main()
