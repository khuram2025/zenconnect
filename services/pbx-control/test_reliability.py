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
        self.assertEqual(len(self.esl.sent(f"uuid_record {CALL} mask ")), 2)  # with its start, and then confirmed
        self.assertEqual(self.esl.sent(f"uuid_record {CALL} unmask "), [])
        await self.ctl.pci(TID, {"call_id": CALL}, False)
        self.assertEqual(len(self.esl.sent(f"uuid_record {CALL} unmask ")), 1)

    async def test_a_recording_that_cannot_be_masked_is_stopped(self):
        api = self.esl.api

        async def refuse(cmd):
            return "-ERR" if " mask " in cmd and not cmd.startswith("eval ") else await api(cmd)
        self.esl.api = refuse
        await self.ctl.pci(TID, {"call_id": CALL}, True)
        self.assertEqual((await self.start())["code"], "failed")
        self.assertEqual(len(self.esl.sent(f"uuid_record {CALL} stop ")), 1)

    async def test_a_recording_started_by_the_dial_plan_is_masked_too(self):
        await self.ctl.pci(TID, {"call_id": CALL}, True)
        await self.ev("RECORD_START", CALL, **{"Record-File-Path": REC, "variable_zc_pci_paused": "true"})
        self.assertEqual(set(self.esl.sent(f"uuid_record {CALL} ")), {f"uuid_record {CALL} mask {REC}"})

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
            self.assertFalse((await self.ctl.payment_step(TID, {"call_id": CALL}, pause))["ok"])
        self.assertEqual({(p["paused"], p["confirmed"]) for p in self.pauses()}, {(True, False)})  # never as an end

    async def test_the_screen_recorder_goes_on_only_after_a_confirmed_resume(self):
        api, refuse = self.esl.api, " unmask "
        self.esl.vars[CALL]["zen_recording"] = REC

        async def answer(cmd):
            return "-ERR refused" if refuse and refuse in cmd else await api(cmd)
        self.esl.api = answer
        self.ctl.monitors.adopted = True
        await self.ctl.payment_step(TID, {"call_id": CALL}, True)
        self.assertEqual((await self.ctl.payment_step(TID, {"call_id": CALL}, False))["ok"], False)
        self.assertEqual([p["paused"] for p in self.pauses()], [True])
        self.assertTrue((await self.ctl.parties(TID, {"call_id": CALL}))["pci"])
        refuse = None
        self.assertTrue((await self.ctl.payment_step(TID, {"call_id": CALL}, False))["ok"])
        self.assertEqual([p["paused"] for p in self.pauses()], [True, False])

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


class PaymentConfirmed(Base):
    """pci_pause and pci_resume say ok only after everything they hide or show has confirmed it."""
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.esl.vars[CALL]["zen_recording"] = REC
        self.ctl.streams = {"s1": {"call_id": CALL, "tid": TID}, "s2": {"call_id": CALL, "tid": TID}}
        self.refuse, self.posts, self.status = [], [], {}  # refuse: (part of a command, reply or exception)
        api = self.esl.api

        async def answer(cmd):
            for part, reply in self.refuse:
                if part in cmd.replace(pc.PAYMENT_HOOK, "") and not cmd.startswith("eval "):  # its commands come one by one
                    self.esl.cmds.append(cmd)
                    if isinstance(reply, str):
                        return reply
                    raise reply
            return '{"rows": []}' if cmd == "show channels as json" else await api(cmd)

        async def gw(_method, path, _body=None):
            if path == "/stats":  # which streams there are, asked before each pause and resume
                return 200, {"streams": []}
            self.posts.append(path)
            st = self.status.get(path, 200)
            if not isinstance(st, int):
                raise st
            return st, {}
        self.esl.api, self.ctl.gw = answer, gw

    def tearDown(self):  # whatever fails, the customer stays on the line
        for cmd in ("uuid_kill", "uuid_transfer", "uuid_park", "uuid_bridge", "hupall"):
            self.assertEqual(self.esl.sent(cmd), [])

    def held(self):
        return self.esl.vars[CALL].get("zc_pci_paused") == "true"

    async def pause(self, on=True):
        return await self.ctl.pci(TID, {"call_id": CALL}, on)

    async def test_a_pause_that_everything_confirms(self):
        self.assertEqual(await self.pause(), {"ok": True, "recording_masked": True, "streams": 2})
        self.assertEqual(await self.pause(False), {"ok": True, "recording_masked": False, "streams": 2})
        self.assertFalse(self.held())

    async def test_a_pause_fails_when_one_part_does_and_still_hides_the_others(self):
        for part, refuse, status in (("marker", [("zc_pci_paused true", "-ERR refused")], {}),
                                     ("marker", [("zc_pci_paused true", TimeoutError())], {}),
                                     ("leg", [("execute_on_pre_bridge", "-ERR refused")], {}),
                                     ("recording", [(" mask ", "-ERR refused")], {}), ("recording", [(" mask ", TimeoutError())], {}),
                                     ("recording", [("zen_recording", "-ERR refused")], {}),
                                     ("stream", [], {"/streams/s1/pause": 503}), ("stream", [], {"/streams/s1/pause": OSError()})):
            with self.subTest(part=part, refuse=refuse, status=status):
                self.refuse, self.status = refuse, status
                self.esl.cmds.clear()
                self.posts.clear()
                rep = await self.pause()
                self.assertEqual((rep["ok"], rep["code"], rep["failed"]), (False, "not_hidden", [part]))
                self.assertEqual(rep["recording_masked"], part != "recording")
                self.assertEqual(rep["streams"], 1 if part == "stream" else 2)
                self.assertEqual(self.posts, ["/streams/s1/pause", "/streams/s2/pause"])
                self.assertEqual(self.esl.sent(f"uuid_record {CALL} unmask"), [])
                self.refuse, self.status = [], {}
                self.assertTrue((await self.pause())["ok"])  # asked again, and confirmed this time

    async def test_a_resume_that_is_not_confirmed_leaves_everything_hidden(self):
        for part, refuse, status in (("marker", [("zc_pci_paused false", "-ERR refused")], {}),
                                     ("marker", [("zc_pci_paused false", TimeoutError())], {}),
                                     ("recording", [(" unmask ", "-ERR refused")], {}),
                                     ("recording", [("zc_rec_state", "-ERR refused")], {}),
                                     ("stream", [], {"/streams/s2/resume": 503}), ("stream", [], {"/streams/s2/resume": OSError()})):
            with self.subTest(part=part, refuse=refuse, status=status):
                await self.pause()
                self.refuse, self.status = refuse, status
                self.esl.cmds.clear()
                self.posts.clear()
                rep = await self.pause(False)
                self.assertEqual((rep["ok"], rep["code"], rep["failed"], rep["recording_masked"]), (False, "still_paused", [part], True))
                self.assertTrue(self.held())
                self.assertIn(" mask ", self.esl.sent(f"uuid_record {CALL} ")[-1])
                self.assertEqual(self.posts[-2:], ["/streams/s1/pause", "/streams/s2/pause"])
                self.refuse, self.status = [], {}
                self.assertTrue((await self.pause(False))["ok"])
                self.assertFalse(self.held())

    async def test_nothing_is_asked_to_go_on_before_the_marker_is_confirmed(self):
        await self.pause()
        self.posts.clear()
        self.refuse = [("zc_pci_paused false", "-ERR refused")]
        self.assertFalse((await self.pause(False))["ok"])
        self.assertEqual(self.esl.sent(f"uuid_record {CALL} unmask"), [])
        self.assertEqual([p for p in self.posts if p.endswith("resume")], [])

    async def test_a_stream_or_recording_that_starts_during_a_change_ends_up_as_the_call_does(self):
        def hold(part):  # the first command or request with this part waits
            seen, go, api, gw = asyncio.Event(), asyncio.Event(), self.esl.api, self.ctl.gw

            async def slow(text):
                if part in text and not seen.is_set():
                    seen.set()
                    await go.wait()

            async def slow_api(cmd):
                await slow(cmd)
                return await api(cmd)

            async def slow_gw(method, path, body=None):
                await slow(path)
                return (201, {}) if path == "/streams" else await gw(method, path, body)
            self.esl.api, self.ctl.gw = slow_api, slow_gw
            return seen, go
        req, api, gw = {"call_id": CALL, "mode": "listen", "url": "ws://127.0.0.1:9/x"}, self.esl.api, self.ctl.gw
        self.ctl.streams = {"s1": {"call_id": CALL, "tid": TID}}
        for pause in (True, False):
            for part in ("zc_pci_paused " + str(pause).lower(), "/s1/", "mask "):
                with self.subTest(pause=pause, part=part):
                    self.ctl.streams, self.esl.api, self.ctl.gw = {"s1": {"call_id": CALL, "tid": TID}}, api, gw
                    self.assertTrue((await self.pause(not pause))["ok"])
                    self.posts.clear()
                    seen, go = hold(part)
                    change = asyncio.create_task(self.pause(pause))
                    await asyncio.wait_for(seen.wait(), 1)
                    begun = asyncio.create_task(self.ctl.media_stream_start(TID, req))
                    recorded = asyncio.create_task(self.ctl.on_record_start(CALL, REC))
                    for _ in range(20):
                        await asyncio.sleep(0)
                    go.set()
                    out, rep, _ = await asyncio.wait_for(asyncio.gather(change, begun, recorded), 1)
                    self.assertTrue(out["ok"] and rep["ok"])
                    mine = [p for p in self.posts if rep["stream_id"] in p]
                    self.assertEqual(mine, [f"/streams/{rep['stream_id']}/pause"] if pause else [])
                    self.assertEqual(" mask " in self.esl.sent(f"uuid_record {CALL} ")[-1], pause)
        self.assertEqual(len(self.ctl.payment_locks), 0)  # nothing is kept for calls nobody changes

    async def test_a_recording_that_starts_is_masked_at_once_even_when_a_slow_request_has_the_lock(self):
        await self.pause()
        self.esl.cmds.clear()
        async with self.ctl.payment_lock(CALL):
            t = asyncio.create_task(self.ctl.on_record_start(CALL, REC))
            for _ in range(20):
                await asyncio.sleep(0)
            self.assertEqual(self.esl.sent("uuid_record"), [f"uuid_record {CALL} mask {REC}"])
        await t
        self.assertNotIn(f"uuid_record {CALL} unmask {REC}", self.esl.cmds)

    async def test_a_recording_that_starts_as_the_payment_ends_is_recorded(self):
        for state, last in (("recording", "unmask"), ("paused", "mask")):  # paused: by the agent, who says when it goes on
            with self.subTest(state=state):
                self.esl.vars[CALL].update(zc_pci_paused="true", zc_rec_state=state)
                async with self.ctl.payment_lock(CALL):
                    t = asyncio.create_task(self.ctl.on_record_start(CALL, REC))
                    for _ in range(20):
                        await asyncio.sleep(0)
                    self.esl.vars[CALL]["zc_pci_paused"] = "false"
                await t
                self.assertEqual(self.esl.sent("uuid_record")[-1], f"uuid_record {CALL} {last} {REC}")

    async def test_a_recording_that_starts_before_a_failed_end_is_settled_is_masked(self):
        self.ctl.resuming.add(CALL)
        await self.ev("RECORD_START", CALL, **{"Record-File-Path": REC, "variable_zc_pci_paused": "false"})
        self.assertEqual(self.esl.sent("uuid_record")[-1], f"uuid_record {CALL} mask {REC}")

    async def test_a_mask_without_an_answer_stops_the_recording(self):
        await self.pause()
        self.refuse = [(" mask ", TimeoutError())]
        await self.ctl.on_record_start(CALL, REC)
        self.assertEqual(self.esl.sent("uuid_record")[-1], f"uuid_record {CALL} stop {REC}")
        self.assertEqual((self.esl.vars[CALL]["zc_rec_state"], self.ctl.hiding), ("stopped", {}))

    async def test_a_recording_that_can_be_neither_masked_nor_stopped_is_tried_until_it_is(self):
        await self.pause()
        for end in ("masked", "over", "hung up"):
            with self.subTest(end=end), mock.patch.object(pc, "HIDE_RETRY_S", 0.001):
                self.refuse = [(" mask ", TimeoutError()), (" stop ", "-ERR refused")]
                self.esl.cmds.clear()
                await self.ctl.on_record_start(CALL, REC)
                async def retried():
                    while len(self.esl.sent(f"uuid_record {CALL} mask")) < 3:
                        await asyncio.sleep(0.001)
                await asyncio.wait_for(retried(), 2)
                self.assertGreater(len(self.esl.sent(f"uuid_record {CALL} mask")), 2)
                self.assertEqual(len(self.ctl.hiding), 1)
                if end == "masked":
                    self.refuse = []
                elif end == "over":
                    self.esl.vars[CALL]["zc_pci_paused"] = "false"
                else:
                    self.refuse = [*self.refuse, ("uuid_exists", "false")]
                await asyncio.wait_for(asyncio.gather(*self.ctl.hiding.values()), 6)
                self.assertEqual(self.ctl.hiding, {})
                self.esl.vars[CALL]["zc_pci_paused"] = "true"

    async def test_an_agent_who_resumes_the_recording_while_a_payment_begins_does_not_unmask_it(self):
        self.esl.vars[CALL]["zc_rec_state"] = "paused"
        rep = await asyncio.gather(self.pause(), self.ctl.recording(TID, {"call_id": CALL, "action": "resume"}))
        self.assertTrue(rep[0]["ok"])
        self.assertEqual(rep[1]["code"], "pci_paused")
        self.assertEqual(self.esl.sent(f"uuid_record {CALL} unmask"), [])

    async def test_a_resume_says_so_when_the_pause_may_not_hold_either(self):
        await self.pause()
        self.refuse = [("mask ", "-ERR refused")]  # neither unmask nor mask
        rep = await self.pause(False)
        self.assertEqual((rep["ok"], rep["code"], self.held()), (False, "not_hidden", True))

    async def test_a_recording_that_ended_and_a_stream_the_gateway_lost_do_not_hold_up_a_payment(self):
        self.esl.vars[CALL]["zc_rec_state"] = "stopped"
        self.refuse, self.status = [("mask ", "-ERR refused")], {f"/streams/s1/{x}": 404 for x in ("pause", "resume")}
        self.assertEqual(await self.pause(), {"ok": True, "recording_masked": False, "streams": 1})
        self.assertEqual(await self.pause(False), {"ok": True, "recording_masked": False, "streams": 1})

    async def test_an_agents_own_pause_outlasts_the_payment(self):
        self.esl.vars[CALL]["zc_rec_state"] = "paused"
        self.assertTrue((await self.pause())["recording_masked"])
        self.assertTrue((await self.pause(False))["ok"])
        self.assertEqual(self.esl.sent(f"uuid_record {CALL} unmask"), [])

    async def test_a_stream_that_starts_during_a_payment_is_paused_before_it_hears_anything(self):
        self.ctl.streams = {}
        await self.pause()
        gw, order = self.ctl.gw, []

        async def step(method, path, body=None):
            order.append((method, path.rsplit("/", 1)[-1], len(self.esl.sent("originate"))))
            return (201, {}) if (method, path) == ("POST", "/streams") else await gw(method, path, body)
        self.ctl.gw = step
        req = {"call_id": CALL, "mode": "listen", "url": "ws://127.0.0.1:9/x"}
        self.assertTrue((await self.ctl.media_stream_start(TID, req))["ok"])
        self.assertEqual(order, [("POST", "streams", 0), ("POST", "pause", 0)])
        self.assertEqual(len(self.esl.sent("originate")), 1)

        async def refuse(method, path, body=None):
            return (201 if path == "/streams" else 200 if method == "DELETE" else 503), {}
        self.ctl.gw, before = refuse, dict(self.ctl.streams)
        self.assertEqual((await self.ctl.media_stream_start(TID, req))["code"], "pci_paused")
        self.assertEqual((self.ctl.streams, len(self.esl.sent("originate"))), (before, 1))

    async def test_a_recording_neither_masked_nor_stopped_is_not_called_stopped(self):
        self.esl.vars[CALL].pop("zen_recording")
        self.ctl.calls[CALL] = pc.Call(TID, "inbound")
        await self.pause()
        self.refuse = [(" mask ", "-ERR refused"), (f"uuid_record {CALL} stop", "-ERR refused")]
        self.assertEqual((await self.ctl.recording(TID, {"call_id": CALL, "action": "start"}))["code"], "failed")
        self.assertEqual(self.esl.vars[CALL]["zc_rec_state"], "recording")
        self.assertEqual((await self.pause())["failed"], ["recording"])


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
