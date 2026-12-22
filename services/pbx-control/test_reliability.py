"""Call reliability in pbx-control: replies matched to their own command, call events kept until NATS takes them,
calls whose hangup was never seen, recordings during a payment pause, caller names in any language. Fake event
socket and fake NATS; no FreeSWITCH, no network.

Run: python -m unittest -v test_reliability   (needs nats-py, as in the Dockerfile)
"""
import asyncio
import os
import tempfile
import time
import unittest
import wave
from unittest import mock

import pbx_control as pc
from test_queue_parity import CALL, TID, Base, FakeJs

REC = f"{pc.FS_RECORDINGS_DIR}/acme.test/20260101/{CALL}.wav"


class Writer:
    def __init__(self):
        self.sent = []

    def write(self, data):
        self.sent.append(data.decode())

    async def drain(self):
        pass


class Replies(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.esl = pc.Esl(None)
        self.esl.writer = Writer()
        pc.STATE["esl"] = True

    async def test_a_late_reply_does_not_answer_the_next_command(self):
        with self.assertRaises(asyncio.TimeoutError):
            await self.esl.command("api first", timeout=0.01)
        second = asyncio.create_task(self.esl.api("second"))
        await asyncio.sleep(0)
        self.esl.on_reply({}, "answer to first")
        self.esl.on_reply({}, "answer to second")
        self.assertEqual(await second, "answer to second")

    async def test_a_cancelled_command_keeps_its_place(self):
        first = asyncio.create_task(self.esl.api("first"))
        await asyncio.sleep(0)
        first.cancel()
        await asyncio.gather(first, return_exceptions=True)
        second = asyncio.create_task(self.esl.api("second"))
        await asyncio.sleep(0)
        self.esl.on_reply({}, "answer to first")
        self.esl.on_reply({}, "answer to second")
        self.assertEqual(await second, "answer to second")

    async def test_a_lost_connection_fails_the_waiting_command_at_once(self):
        cmd = asyncio.create_task(self.esl.api("status"))
        await asyncio.sleep(0)
        self.esl.drop_waiting()
        with self.assertRaises(ConnectionError):
            await cmd
        self.assertFalse(self.esl.waiting)

    async def test_a_background_job_is_known_before_it_can_finish(self):
        task = asyncio.create_task(self.esl.bgapi("originate x"))
        await asyncio.sleep(0)
        job = self.esl.writer.sent[0].split("Job-UUID: ")[1].strip()
        fut = self.esl.jobs.pop(job)  # as the event loop does for BACKGROUND_JOB, here before the reply is read
        fut.set_result("+OK")
        self.esl.on_reply({"Reply-Text": "+OK Job-UUID: " + job}, "")
        self.assertEqual(await (await task), "+OK")


class FlakyJs(FakeJs):
    def __init__(self, fail):
        super().__init__()
        self.fail, self.ids = fail, []

    async def publish(self, subject, body, headers=None, **kw):
        self.ids.append(headers["Nats-Msg-Id"])
        if self.fail:
            self.fail -= 1
            raise asyncio.TimeoutError()
        await super().publish(subject, body, **kw)


class Events(Base):
    def flaky(self, fail):
        self.js = self.ctl.js = FlakyJs(fail)
        p = mock.patch.object(pc, "OUTBOX_RETRY_S", 0)
        p.start()
        self.addCleanup(p.stop)

    async def test_an_event_nats_did_not_take_is_sent_again_in_order(self):
        self.flaky(2)
        await self.ctl.publish(TID, "started", {"n": 1}, CALL)
        await self.ctl.publish(TID, "ended", {"n": 2}, CALL)
        await self.ctl.outbox_task
        self.assertEqual([s.rsplit(".", 1)[1] for s, _ in self.js.events], ["started", "ended"])
        self.assertEqual(len(set(self.js.ids)), 2)  # a retry keeps its id, so JetStream stores it once
        self.assertFalse(self.ctl.outbox)

    async def test_the_agent_is_released_although_the_ended_event_failed_once(self):
        self.flaky(1)
        call = self.ctl.calls[CALL] = pc.Call(TID, "inbound")
        call.started = True
        await self.ev("CHANNEL_HANGUP_COMPLETE", CALL)
        await self.ctl.outbox_task
        self.assertEqual(len(self.events("ended")), 1)
        self.assertNotIn(CALL, self.ctl.calls)

    async def test_the_waiting_list_is_bounded(self):
        self.flaky(10 ** 6)
        with mock.patch.object(pc, "OUTBOX_MAX", 3):
            for n in range(5):
                await self.ctl.publish(TID, "held", {"n": n}, CALL)
        self.assertEqual(len(self.ctl.outbox), 3)
        self.ctl.outbox_task.cancel()


class LostCalls(Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.up, api = set(), self.esl.api

        async def answer(cmd):
            if cmd.startswith("uuid_exists "):
                if self.up is None:
                    raise ConnectionError("ESL closed")
                return "true" if cmd.split()[1] in self.up else "false"
            return await api(cmd)
        self.esl.api = answer

    def old_call(self):
        call = self.ctl.calls[CALL] = pc.Call(TID, "inbound")
        call.started, call.t0 = True, time.time() - 600
        call.original_identity = {"caller_id_number": "+15550100"}
        return call

    async def test_a_call_that_vanished_is_closed_once(self):
        self.old_call()
        self.ctl.bridges[(TID, CALL, "k1", 1)] = None
        await self.ctl.sweep_calls(recheck=0)
        await self.ctl.sweep_calls(recheck=0)
        (d,) = self.events("ended")
        self.assertEqual((d["call_id"], d["caller_id_number"], d["reconciled"]), (CALL, "+15550100", True))
        self.assertAlmostEqual(d["duration_sec"], 600, delta=5)
        self.assertFalse(self.ctl.calls or self.ctl.bridges)

    async def test_a_live_a_new_and_an_unknown_call_are_left_alone(self):
        self.old_call()
        self.up = {CALL}
        await self.ctl.sweep_calls(recheck=0)
        self.up = set()
        self.ctl.calls[CALL].t0 = time.time()
        await self.ctl.sweep_calls(recheck=0)
        self.old_call()
        self.up = None
        with self.assertRaises(ConnectionError):
            await self.ctl.sweep_calls(recheck=0)
        self.assertIn(CALL, self.ctl.calls)
        self.assertEqual(self.events("ended"), [])

    async def test_an_agent_leg_that_vanished_releases_the_agent(self):
        self.old_call()
        self.up = {CALL}
        self.ctl.agent_legs["leg"] = {"call_id": CALL, "contact_id": "k1", "queue_id": "q1", "extension": "1001", "attempt": 1,
                                      "tid": TID, "t0": time.monotonic() - 600, "answered": True, "joined": True,
                                      "ringing": asyncio.get_running_loop().create_future()}
        await self.ctl.sweep_calls(recheck=0)
        self.assertEqual(self.events("agent_released")[0]["extension"], "1001")
        self.assertFalse(self.ctl.agent_legs)

    async def test_calls_alive_names_only_this_companys_live_calls(self):
        other = "7c0c1e0e-1b8a-4b4a-9b8b-1b7d6a4c2f10"
        self.ctl.calls[other] = pc.Call("someone-else", "inbound")
        self.up = {CALL, other}
        self.assertEqual(await self.ctl.calls_alive(TID, {"call_ids": [CALL, other]}), {"ok": True, "alive": [CALL]})
        self.assertEqual((await self.ctl.calls_alive(TID, {"call_ids": ["x"]}))["code"], "invalid")

    async def test_finished_queue_calls_leave_memory(self):
        await self.ctl.bridge(TID, {"call_id": CALL, "contact_id": "k1", "queue_id": "q1", "attempt": 1,
                                    "targets": [{"type": "extension", "value": "1002", "attempt": 1}]})
        self.assertTrue(self.ctl.bridges)
        await self.ev("CHANNEL_HANGUP_COMPLETE", CALL)
        self.assertFalse(self.ctl.bridges)


class PaymentPause(Base):
    async def start(self):
        self.ctl.calls[CALL] = pc.Call(TID, "inbound")
        return await self.ctl.recording(TID, {"call_id": CALL, "action": "start"})

    async def test_a_recording_started_during_a_payment_is_masked_until_it_ends(self):
        await self.ctl.pci(TID, {"call_id": CALL}, True)
        rep = await self.start()
        self.assertEqual((rep["ok"], rep["state"], rep["pci"]), (True, "paused", True))
        self.assertEqual(len(self.esl.sent(f"uuid_record {CALL} mask ")), 1)
        self.assertEqual(self.esl.sent(f"uuid_record {CALL} unmask "), [])
        await self.ctl.pci(TID, {"call_id": CALL}, False)
        self.assertEqual(len(self.esl.sent(f"uuid_record {CALL} unmask ")), 1)

    async def test_a_recording_that_cannot_be_masked_is_stopped(self):
        api = self.esl.api

        async def refuse(cmd):
            return "-ERR" if " mask " in cmd else await api(cmd)
        self.esl.api = refuse
        await self.ctl.pci(TID, {"call_id": CALL}, True)
        self.assertEqual((await self.start())["code"], "failed")
        self.assertEqual(len(self.esl.sent(f"uuid_record {CALL} stop ")), 1)

    async def test_a_recording_started_by_the_dial_plan_is_masked_too(self):
        await self.ctl.pci(TID, {"call_id": CALL}, True)
        await self.ev("RECORD_START", CALL, **{"Record-File-Path": REC, "variable_zc_pci_paused": "true"})
        self.assertEqual(self.esl.sent(f"uuid_record {CALL} mask "), [f"uuid_record {CALL} mask {REC}"])

    async def test_an_event_read_after_the_payment_does_not_mask(self):
        await self.ctl.pci(TID, {"call_id": CALL}, True)
        await self.ctl.pci(TID, {"call_id": CALL}, False)
        await self.ev("RECORD_START", CALL, **{"Record-File-Path": REC, "variable_zc_pci_paused": "true"})
        self.assertEqual(self.esl.sent(f"uuid_record {CALL} mask "), [])

    def pauses(self):
        return [b["data"] for s, b in self.ctl.js.events if s == f"zc.{TID}.call.payment_pause"]

    async def test_the_screen_recorder_is_told_when_a_payment_begins_and_ends(self):
        before = pc.now_iso()
        await self.ctl.payment_step(TID, {"call_id": CALL}, True)
        self.assertEqual([(p["call_id"], p["paused"]) for p in self.pauses()], [(CALL, True)])
        self.assertGreaterEqual(self.pauses()[0]["at"], before)
        await self.ctl.payment_step(TID, {"call_id": CALL}, False)
        self.assertEqual([p["paused"] for p in self.pauses()], [True, False])

    async def test_a_slow_nats_does_not_hold_up_the_payment_pause(self):
        self.esl.vars[CALL]["zen_recording"] = REC
        steps, pci, publish = [], self.ctl.pci, self.ctl.publish

        async def slow(*a):
            steps.append(("event", bool(self.esl.sent(f"uuid_setvar {CALL} zc_pci_paused true")), bool(self.esl.sent(f"uuid_record {CALL} mask "))))
            await publish(*a)

        async def hidden(*a):
            out = await pci(*a)
            steps.append("all of pci() is done")
            return out
        self.ctl.publish, self.ctl.pci = slow, hidden
        await self.ctl.payment_step(TID, {"call_id": CALL}, True)
        self.assertEqual(steps, ["all of pci() is done", ("event", True, True)])

    async def test_a_pause_that_fails_on_the_way_is_announced_and_a_resume_is_not(self):
        async def broken(cmd):
            if "uuid_getvar" in cmd:
                return TID
            raise ConnectionError
        self.esl.api = broken
        for pause in (True, False):
            with self.assertRaises(ConnectionError):
                await self.ctl.payment_step(TID, {"call_id": CALL}, pause)
        self.assertEqual([p["paused"] for p in self.pauses()], [True])

    async def test_a_pause_of_a_call_of_another_company_is_not_announced(self):
        self.esl.vars[CALL]["zc_tenant_id"] = "cccccccc-0000-4000-8000-000000000009"
        self.assertEqual((await self.ctl.payment_step(TID, {"call_id": CALL}, True))["code"], "tenant_mismatch")
        self.assertEqual((await self.ctl.payment_step(TID, {"call_id": 7}, True))["code"], "invalid")
        self.assertEqual(self.pauses(), [])

    async def test_the_screen_recorder_can_ask_who_is_on_the_call_now(self):
        call = self.ctl.calls[CALL] = pc.Call(TID, "inbound")
        for ext in ("1001", "1002"):
            call.add_ext(ext)
        call.peer_ext = "1001"
        self.assertEqual(await self.ctl.parties(TID, {"call_id": CALL}), {"ok": True, "extensions": ["1001"], "pci": False})
        call.peer_ext = None  # 1001 passed the call on, 1002 has not answered yet
        await self.ctl.pci(TID, {"call_id": CALL}, True)
        self.assertEqual(await self.ctl.parties(TID, {"call_id": CALL}), {"ok": True, "extensions": [], "pci": True})
        self.assertEqual((await self.ctl.parties("0" * 8 + TID[8:], {"call_id": CALL}))["code"], "tenant_mismatch")


class RecordingReady(Base):
    async def test_the_event_says_when_the_audio_began(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(pc, "RECORDINGS_DIR", d):
            rel = REC[len(pc.FS_RECORDINGS_DIR) + 1:]
            os.makedirs(os.path.dirname(os.path.join(d, rel)))
            with wave.open(os.path.join(d, rel), "wb") as w:
                w.setparams((2, 2, 8000, 0, "NONE", ""))
                w.writeframes(bytes(4 * 8000 * 3))
            await self.ctl.on_record_stop({"Unique-ID": CALL, "variable_zc_tenant_id": TID, "Record-File-Path": REC,
                                           "Event-Date-Timestamp": "1798000010500000"})
        data = [b["data"] for s, b in self.ctl.js.events if s.endswith(".recording_ready")][0]
        self.assertEqual((data["duration_sec"], data["started_at"]), (3.0, pc.ts(1798000007500000)))


class CallerNames(Base):
    def test_letters_of_any_language_stay_and_signs_that_break_the_command_go(self):
        self.assertEqual(pc.caller_name("[Sales] محمّد علي", 48), "[Sales] محمّد علي")
        self.assertEqual(pc.caller_name("Zoë', x={1}\n\u202e|", 48), "Zoë x1")
        self.assertEqual(pc.caller_name(None, 48), "")
        self.assertTrue(pc.NAME_RE.match("شركة محمّد"))
        self.assertFalse(pc.NAME_RE.match("a,b"))

    async def test_an_arabic_name_reaches_the_agents_phone(self):
        await self.ctl.bridge(TID, {"call_id": CALL, "contact_id": "k1", "queue_id": "q1", "attempt": 1, "caller_id_name": "محمد علي",
                                    "targets": [{"type": "extension", "value": "1002", "attempt": 1}]})
        self.assertIn("origination_caller_id_name='محمد علي'", self.esl.sent("bgapi originate")[0])


if __name__ == "__main__":
    unittest.main()
