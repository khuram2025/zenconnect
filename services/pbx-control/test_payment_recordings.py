"""A payment pause and what FreeSWITCH or the gateway did not say: recordings that begin while nothing is answered, and events
lost with the event socket or in a restart of this service. The streams are in test_payment_restart."""
import re
import asyncio
import unittest
from unittest import mock

import pbx_control as pc
from test_queue_parity import CALL, TID, Base

REC = f"{pc.FS_RECORDINGS_DIR}/acme.test/20260101/{CALL}.wav"
SID = "aaaaaaaa-0000-4000-8000-000000000001"


class LateRecordings(Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.refuse, self.files, self.streams, self.posts = [], [], [], []
        api = self.esl.api

        async def answer(cmd):
            for part, reply in self.refuse:
                if part in cmd and not cmd.startswith("eval "):  # its commands come one by one
                    self.esl.cmds.append(cmd)
                    if isinstance(reply, str):
                        return reply
                    raise reply
            if cmd == "show channels as json":
                return '{"row_count":1,"rows":[{"uuid":"%s","callstate":"ACTIVE"}]}' % CALL
            if cmd.startswith("uuid_buglist"):
                return "<media-bugs>\n" + "".join(f" <media-bug>\n  <function>session_record</function>\n  <target>{f}</target>\n </media-bug>\n"
                                                  for f in self.files) + "</media-bugs>\n"
            return await api(cmd)
        self.esl.api = answer

        async def gw(method, path, body=None):
            self.posts.append(f"{method} {path}")
            return (200, {"streams": self.streams}) if path == "/stats" else (200, {"ok": True})
        self.ctl.gw = gw
        p = mock.patch.object(pc, "HIDE_RETRY_S", 0.001)
        p.start()
        self.addCleanup(p.stop)

    async def pause(self, on=True):
        return await self.ctl.payment_step(TID, {"call_id": CALL}, on)

    def told(self):
        return [(d["paused"], d["confirmed"]) for s, e in self.js.events if s.endswith("payment_pause") for d in [e["data"]]]

    async def test_lookup_error_during_payment_does_not_leave_a_late_recording_open(self):
        self.assertTrue((await self.pause())["ok"])
        self.refuse = [("uuid_getvar " + CALL + " zc_pci_paused", "-ERR temporary")]
        await self.begins()
        self.refuse.clear()
        self.assertTrue(self.esl.sent(f"uuid_record {CALL} mask "))
        await self.hidden()
        self.assertFalse(self.esl.sent("uuid_record " + CALL + " unmask "))

    async def test_unreadable_marker_does_not_allocate_a_stream(self):
        self.assertTrue((await self.pause())["ok"])
        self.refuse = [("uuid_getvar " + CALL + " zc_pci_paused", "-ERR temporary")]
        async def allocate(method, path, body=None):
            self.posts.append(path)
            return (201 if path == "/streams" else 200), {}
        self.ctl.gw = allocate
        self.posts.clear()
        response = await self.ctl.media_stream_start(TID, {"call_id": CALL, "mode": "listen", "url": "ws://127.0.0.1:9/x"})
        self.assertFalse(response["ok"])
        self.assertFalse(self.posts)
        self.assertFalse(self.ctl.streams)

    async def test_an_error_reply_is_no_payment_only_when_the_call_is_over(self):
        lookup = f"uuid_getvar {CALL} zc_pci_paused"
        for reply in ("-ERR temporary", "", "maybe"):
            with self.subTest(reply=reply):
                self.refuse = [(lookup, reply), ("uuid_exists", "true")]
                with self.assertRaises(RuntimeError):
                    await self.ctl.payment_held(CALL)
                self.assertFalse(await self.ctl.check_call_recordings(CALL))  # asked again
                self.refuse = [(lookup, reply), ("uuid_exists", "-ERR")]
                with self.assertRaises(RuntimeError):
                    await self.ctl.payment_held(CALL)
        self.refuse = [(lookup, "-ERR No such channel!"), ("uuid_exists", "false")]
        self.assertFalse(await self.ctl.payment_held(CALL))
        self.assertTrue(await self.ctl.check_call_recordings(CALL))  # not asked for ever

    async def test_a_recording_the_agent_paused_is_not_opened_when_its_state_is_not_known(self):
        self.esl.vars[CALL] |= {"zen_recording": REC, "zc_rec_state": "paused"}
        self.refuse = [(f"uuid_getvar {CALL} zc_rec_state", "-ERR temporary"), ("uuid_exists", "true")]
        self.assertEqual(await self.ctl.settle_recording(CALL, REC, True), (None, True))
        self.assertEqual(self.esl.sent(f"uuid_record {CALL} unmask"), [])
        self.refuse = []
        self.assertEqual(await self.ctl.settle_recording(CALL, REC, True), ("open", False))  # the agent's pause stays
        self.assertEqual(self.esl.sent(f"uuid_record {CALL} unmask"), [])

    async def test_a_supervisor_found_again_is_not_let_in_when_the_marker_is_not_known(self):
        leg = "cccccccc-0000-4000-8000-000000000003"
        self.esl.vars[leg] = {"zc_tenant_id": TID, "zc_monitor_checked": "true", "zc_monitor_mode": "listen", "zc_monitor_call": CALL,
                              "zc_monitor_target": CALL, "zc_monitor_sup": "1009", "zc_monitor_agent": "1001", "zc_monitor_notify": "true"}
        self.refuse = [(f"uuid_getvar {CALL} zc_pci_paused", "-ERR temporary"), ("uuid_exists", "true")]
        with self.assertRaises(RuntimeError):  # whoever asked hangs up the supervisor's phone
            await self.ctl.monitors.adopt_leg(leg, "m1", True)
        self.assertEqual(self.ctl.monitors.live, {})

    async def begins(self):
        self.files = [REC]
        self.esl.cmds.clear()
        await self.ctl.on_record_start(CALL, REC)

    async def hidden(self):
        await asyncio.wait_for(asyncio.gather(*self.ctl.hiding.values()), 3)
        self.assertEqual(self.ctl.hiding, {})
        self.assertEqual(self.esl.sent("uuid_record")[-1], f"uuid_record {CALL} mask {REC}")

    async def test_a_recording_that_begins_while_nothing_is_answered_is_hidden_afterwards_and_the_agent_is_told(self):
        for error in (TimeoutError(), ConnectionError("ESL closed")):
            with self.subTest(error=type(error).__name__):
                self.assertTrue((await self.pause())["ok"])
                self.js.events.clear()
                self.refuse = [("", error)]
                await self.begins()
                await asyncio.sleep(0.02)
                self.assertEqual(self.told(), [(True, False)])
                self.assertEqual(len(self.ctl.hiding), 1)
                self.refuse = []
                await self.hidden()
                self.assertEqual(self.told(), [(True, False), (True, True)])

    async def test_a_payment_that_ends_before_the_answer_leaves_the_recording_on_and_says_nothing_more(self):
        await self.pause()
        self.refuse = [("", TimeoutError())]
        await self.begins()
        self.refuse = []
        self.assertTrue((await self.pause(False))["ok"])
        self.js.events.clear()
        await asyncio.wait_for(asyncio.gather(*self.ctl.hiding.values()), 3)
        self.assertEqual((self.told(), self.ctl.hiding), ([], {}))

    async def test_a_recording_that_ended_by_itself_is_not_tried_for_ever(self):
        await self.pause()
        self.refuse = [(" mask ", "-ERR"), (" stop ", "-ERR")]
        await self.begins()
        self.files = []
        await asyncio.wait_for(asyncio.gather(*self.ctl.hiding.values()), 3)
        self.assertEqual(self.told()[-1], (True, True))

    async def test_a_pause_asked_for_again_is_not_confirmed_while_a_recording_is_not_hidden(self):
        await self.pause()
        self.refuse = [(" mask ", "-ERR"), (" stop ", "-ERR")]
        await self.begins()
        self.assertEqual((await self.pause())["code"], "not_hidden")
        self.refuse = []
        await self.hidden()
        self.assertTrue((await self.pause())["ok"])

    async def test_a_recording_that_began_while_the_event_socket_was_down_is_hidden(self):
        await self.pause()
        self.esl.cmds.clear()
        self.files = [REC]  # its RECORD_START was lost
        self.refuse = [("show channels", TimeoutError())]
        self.ctl.connected()
        await asyncio.sleep(0.02)
        self.assertEqual(self.esl.sent("uuid_record"), [])
        self.refuse = []
        await asyncio.sleep(0.05)
        self.assertEqual(self.esl.sent("uuid_record")[-1], f"uuid_record {CALL} mask {REC}")
        self.esl.cmds.clear()
        self.assertTrue((await self.pause(False))["ok"])
        self.ctl.connected()
        await asyncio.sleep(0.05)
        self.assertEqual(self.esl.sent(f"uuid_record {CALL} mask"), [])  # no payment holds the call now

    async def test_after_a_restart_the_agent_is_told_when_a_recording_cannot_be_hidden(self):
        self.esl.vars[CALL]["zc_pci_paused"] = "true"  # from before the restart
        self.files, self.refuse = [REC], [(" mask ", "-ERR"), (" stop ", "-ERR")]
        self.ctl.connected()
        await asyncio.sleep(0.05)
        self.assertEqual(self.told(), [(True, False)])
        self.refuse = []
        await self.hidden()
        self.assertEqual(self.told(), [(True, False)])  # not known what else was not hidden before: the agent asks again
        self.assertTrue((await self.pause())["ok"])
        self.assertEqual(self.told()[-1], (True, True))

    async def test_a_recording_that_begins_right_after_a_restart_and_cannot_be_hidden_is_told_too(self):
        self.esl.vars[CALL]["zc_pci_paused"] = "true"  # from before the restart
        self.refuse = [(" mask ", "-ERR"), (" stop ", "-ERR")]
        await self.begins()  # before the look at the calls after the restart
        self.assertEqual((self.told(), len(self.ctl.hiding)), ([], 1))
        self.ctl.connected()
        await asyncio.sleep(0.05)
        self.assertEqual(self.told(), [(True, False)])
        self.refuse = []
        await self.hidden()
        self.assertEqual(self.told(), [(True, False)])

    async def test_hiding_does_not_wait_for_the_event_and_the_events_keep_their_order(self):
        await self.pause()
        self.js.events.clear()
        publish, gate = self.js.publish, asyncio.Event()

        async def hangs(*a, **k):
            await gate.wait()
            await publish(*a, **k)
        self.js.publish = hangs
        self.refuse = [(" mask ", "-ERR"), (" stop ", "-ERR")]
        await asyncio.wait_for(self.begins(), 1)
        self.refuse = []
        await self.hidden()
        end = asyncio.create_task(self.pause(False))
        await asyncio.sleep(0.02)
        self.assertEqual(self.told(), [])
        gate.set()
        self.assertTrue((await end)["ok"])
        self.assertEqual(self.told(), [(True, False), (True, True), (False, True)])
        await asyncio.sleep(0)
        self.assertEqual(self.ctl.saying, {})

    async def test_the_agent_is_told_soon_when_the_phone_system_is_slow_and_once(self):
        await self.pause()
        self.js.events.clear()
        api, gate = self.esl.api, asyncio.Event()

        async def slow(cmd):
            if cmd.startswith("uuid_record"):
                await gate.wait()
            return await api(cmd)
        self.esl.api, self.files = slow, [REC]
        with mock.patch.object(pc, "HIDE_TELL_S", 0.01):
            t = asyncio.create_task(self.ctl.on_record_start(CALL, REC))
            await asyncio.sleep(0.05)
            self.assertEqual(self.told(), [(True, False)])  # no answer yet
            gate.set()
            await t
        self.assertEqual(self.told(), [(True, False), (True, True)])
        self.assertEqual(self.ctl.hiding, {})

    async def test_a_recording_that_is_hidden_at_once_says_nothing(self):
        await self.pause()
        self.js.events.clear()
        await self.begins()
        self.assertEqual(self.told(), [])

    async def test_two_recordings_are_both_hidden_before_the_agent_is_told_so(self):
        await self.pause()
        self.js.events.clear()
        other = REC.replace(".wav", "-2.wav")
        self.refuse = [(" mask ", "-ERR"), (" stop ", "-ERR")]
        self.files = [REC, other]
        for f in self.files:
            await self.ctl.on_record_start(CALL, f)
        self.refuse = [(f"mask {other}", "-ERR"), (f"stop {other}", "-ERR")]
        await asyncio.sleep(0.05)
        self.assertEqual((self.told(), len(self.ctl.hiding)), ([(True, False)], 1))
        self.refuse = []
        await asyncio.wait_for(asyncio.gather(*self.ctl.hiding.values()), 6)
        self.assertEqual(self.told(), [(True, False), (True, True)])

    async def test_both_existing_files_and_unlisted_file_are_masked(self):
        self.esl.vars[CALL]["zen_recording"] = REC
        self.files = [REC, REC.replace(".wav", "-2.wav")]
        self.assertTrue((await self.pause())["ok"])
        self.assertTrue((await self.pause(False))["ok"])
        for op in ("mask", "unmask"):
            self.assertCountEqual(self.esl.sent(f"uuid_record {CALL} {op} "),
                                  [f"uuid_record {CALL} {op} {p}" for p in self.files])
        self.esl.cmds.clear()
        self.esl.vars[CALL].pop("zen_recording")
        self.assertTrue((await self.pause())["recording_masked"])
        self.assertEqual(len(self.esl.sent(f"uuid_record {CALL} mask ")), 2)

    async def test_no_confirmation_if_inventory_or_any_mask_fails(self):
        self.esl.vars[CALL]["zen_recording"] = REC
        self.files = [REC, REC.replace(".wav", "-2.wav")]
        for failure in ("uuid_buglist", "mask " + REC, "mask " + self.files[1], "zen_recording"):
            with self.subTest(failure=failure):
                self.esl.cmds.clear()
                self.refuse = [(failure, "-ERR refused")]
                self.assertFalse((await self.pause())["ok"])
                self.assertIn(f"uuid_record {CALL} mask {REC}", self.esl.cmds)
                if failure != "uuid_buglist":
                    self.assertIn(f"uuid_record {CALL} mask {self.files[1]}", self.esl.cmds)

    async def test_known_streams_are_paused_also_when_the_gateway_does_not_say_which_there_are(self):
        self.ctl.streams[SID] = {"call_id": CALL, "tid": TID, "mode": "listen", "leg": None, "ai": None}
        self.streams = [{"stream_id": SID, "closed": False}]  # an older gateway: not said on which call
        self.assertEqual((await self.pause())["failed"], ["stream"])
        self.assertIn(f"POST /streams/{SID}/pause", self.posts)


class StartsMuted(Base):
    """What keeps a new recording silent when this service is not there to hide it (the dial plan: pbx-provisioner)."""
    OTHER = "bbbbbbbb-0000-4000-8000-000000000002"

    async def asyncSetUp(self):
        await super().asyncSetUp()
        p = mock.patch.object(self.ctl, "domain", lambda tid: "acme.test")
        p.start()
        self.addCleanup(p.stop)
        self.refuse, api = {}, self.esl.api

        async def answer(cmd):
            for part, reply in self.refuse.items():
                if part in cmd:
                    if isinstance(reply, str):
                        return reply
                    raise reply
            if cmd == "show channels as json":  # no supervisor listens
                return '{"row_count":1,"rows":[{"uuid":"%s","callstate":"ACTIVE"}]}' % CALL
            return await api(cmd)
        self.esl.api = answer

    async def pci(self, on):
        return await self.ctl.pci(TID, {"call_id": CALL}, on)

    async def start(self):
        return await self.ctl.recording(TID, {"call_id": CALL, "action": "start"})

    def marker(self, leg):
        return self.esl.vars.get(leg, {}).get("zc_pci_paused")

    async def test_started_and_muted_in_one_command(self):
        await self.pci(True)
        self.esl.cmds.clear()
        rep = await self.start()
        self.assertEqual((rep["ok"], rep["state"], rep["pci"]), (True, "paused", True))
        path = self.esl.vars[CALL]["zen_recording"]
        self.assertEqual(self.esl.sent("eval "), [f"eval ${{uuid_record({CALL} start {path})}}${{uuid_record({CALL} mask {path})}}"])
        at = self.esl.cmds.index(self.esl.sent("eval ")[0])
        self.assertEqual(self.esl.cmds[at + 1:at + 3], [f"uuid_record {CALL} start {path}", f"uuid_record {CALL} mask {path}"])
        self.assertEqual(len(self.esl.sent(f"uuid_record {CALL} start")), 1)

    async def test_muted_while_the_marker_is_not_known(self):
        self.refuse = {f"uuid_getvar {CALL} zc_pci_paused": TimeoutError()}
        self.assertFalse((await self.start())["ok"])
        self.assertEqual(len(self.esl.sent("eval ")), 1)
        for t in self.ctl.hiding.values():
            t.cancel()

    async def test_without_a_payment_it_starts_as_before(self):
        self.assertEqual((await self.start())["state"], "recording")
        self.assertEqual((self.esl.sent("eval "), self.esl.sent(f"uuid_record {CALL} mask")), ([], []))

    async def test_both_legs_are_marked_and_cleared(self):
        for name in ("signal_bond", "bridge_uuid"):
            with self.subTest(name):
                self.esl.vars[CALL].pop("signal_bond", None)
                self.esl.vars[CALL][name] = self.OTHER
                self.assertTrue((await self.pci(True))["ok"])
                self.assertEqual((self.marker(CALL), self.marker(self.OTHER)), ("true", "true"))
                del self.esl.vars[CALL][name]  # the end of the payment knows the leg by itself, also after a restart
                self.assertTrue((await self.pci(False))["ok"])
                self.assertEqual((self.marker(CALL), self.marker(self.OTHER)), ("false", "false"))
                self.assertNotIn("zc_pci_legs", self.esl.vars[CALL])

    async def test_a_leg_that_cannot_be_marked_is_said(self):
        self.esl.vars[CALL]["signal_bond"] = self.OTHER
        self.refuse = {f"uuid_setvar {self.OTHER}": "-ERR", f"uuid_exists {self.OTHER}": "true"}
        rep = await self.pci(True)
        self.assertEqual((rep["code"], rep["failed"], self.marker(CALL)), ("not_hidden", ["leg"], "true"))
        self.refuse[f"uuid_exists {self.OTHER}"] = "false"  # it has hung up
        self.assertTrue((await self.pci(True))["ok"])

    async def test_a_recording_on_the_other_leg_is_muted_and_goes_on_after_the_payment(self):
        other = REC.replace(CALL, self.OTHER)
        self.esl.vars[CALL]["signal_bond"] = self.OTHER
        for state, unmasked in (("recording", 1), ("paused", 0)):  # an agent's own pause stays
            with self.subTest(state):
                self.esl.cmds.clear()
                self.esl.vars[self.OTHER] = {"zen_recording": other, "zc_rec_state": state}
                rep = await self.pci(True)
                self.assertTrue(rep["ok"] and rep["recording_masked"])
                self.assertEqual(self.esl.sent("uuid_record "), [f"uuid_record {self.OTHER} mask {other}"])
                self.assertTrue((await self.pci(False))["ok"])
                self.assertEqual(len(self.esl.sent(f"uuid_record {self.OTHER} unmask {other}")), unmasked)

    async def test_a_recording_on_the_other_leg_that_cannot_be_muted_or_opened_is_said(self):
        other = REC.replace(CALL, self.OTHER)
        self.esl.vars[CALL]["signal_bond"] = self.OTHER
        self.esl.vars[self.OTHER] = {"zen_recording": other, "zc_rec_state": "recording"}
        for refused in (f"uuid_record {self.OTHER} mask", f"uuid_buglist {self.OTHER}"):
            with self.subTest(refused):
                self.refuse = {refused: "-ERR", "uuid_exists": "true"}
                self.assertEqual((await self.pci(True))["failed"], ["leg"])
        self.refuse["uuid_exists"] = "false"  # it has hung up
        self.assertTrue((await self.pci(True))["ok"])
        self.refuse = {f"uuid_record {self.OTHER} unmask": "-ERR", "uuid_exists": "true"}
        self.assertEqual((await self.pci(False))["code"], "still_paused")
        self.refuse = {}
        self.assertTrue((await self.pci(False))["ok"])  # it is still found
        self.assertTrue(self.esl.sent(f"uuid_record {self.OTHER} unmask {other}"))

    async def test_when_the_legs_are_not_known_nothing_is_confirmed(self):
        self.esl.vars[CALL]["signal_bond"] = self.OTHER
        self.refuse = {f"uuid_getvar {CALL} signal_bond": "-ERR temporary"}
        self.assertEqual((await self.pci(True))["failed"], ["leg"])
        self.refuse = {}
        await self.pci(True)
        self.refuse = {f"uuid_getvar {CALL} zc_pci_legs": "-ERR temporary"}
        self.assertFalse((await self.pci(False))["ok"])
        self.assertEqual((self.marker(CALL), self.marker(self.OTHER)), ("true", "true"))

    async def test_a_leg_that_cannot_be_cleared_keeps_the_payment_hidden(self):
        self.esl.vars[CALL]["signal_bond"] = self.OTHER
        await self.pci(True)
        self.refuse = {f"uuid_setvar {self.OTHER} zc_pci_paused false": "-ERR", f"uuid_exists {self.OTHER}": "true"}
        self.assertEqual((await self.pci(False))["code"], "still_paused")
        self.assertEqual((self.marker(CALL), self.marker(self.OTHER)), ("true", "true"))


class NotRecorded(StartsMuted):
    """The caller opted out, or the queue is set not to record: also when FreeSWITCH refuses to store or to say so."""
    PATH = f"{pc.FS_RECORDINGS_DIR}/acme.test/20261222/{CALL}.wav"

    async def asyncSetUp(self):
        await super().asyncSetUp()
        p = mock.patch.object(pc.denials, "RETRY_S", 0)
        p.start()
        self.addCleanup(p.stop)
        self.running = {}  # leg -> its recordings
        api = self.esl.api

        async def answer(cmd):
            verb, leg, *more = (cmd + " ").split(" ")
            if verb == "uuid_buglist" and not any(part in cmd for part in self.refuse):
                return "<media-bugs>" + "".join(f"<target>{p}</target>" for p in self.running.get(leg, ())) + "</media-bugs>"
            out = await api(cmd)
            if verb == "uuid_record" and more[0] == "stop" and out.startswith("+OK"):
                self.running[leg].remove(more[1])
            return out
        self.esl.api = answer

    async def settle(self):
        for _ in range(100):
            await asyncio.sleep(0)

    async def queue(self, rec):
        await self.ctl.queue_media(TID, CALL, {"media": {"recording": rec, "opt_out_digit": "9"}})

    async def opt_out(self):
        await self.queue("opt_out")
        await self.ctl.on_queue_dtmf(CALL, "9")
        await self.ctl.stop_queue_media(CALL)

    async def restart(self):
        """This service starts again and knows only what is on disk and in FreeSWITCH."""
        for t in list(self.ctl.denials.tasks.values()):
            t.cancel()
        await asyncio.sleep(0)
        self.ctl.denials = pc.denials.Denials(self.ctl, pc.DENIED_DIR)

    def files(self):
        return sorted(p.name for p in pc.DENIED_DIR.glob("*"))

    async def test_a_rule_that_was_refused_outlives_a_restart_and_is_stored_later(self):
        for rule, code, var in ((self.opt_out, "caller_opted_out", "zc_rec_optout"),
                                (lambda: self.queue("off"), "queue_no_record", "zc_queue_recording")):
            for reply in ("-ERR temporary", TimeoutError()):
                with self.subTest(var=var, reply=reply):
                    self.refuse = {"uuid_exists": "true", f"uuid_setvar {CALL} {var}": reply}
                    await rule()
                    self.assertEqual(self.files(), [f"{CALL}.denied"])
                    await self.restart()
                    self.assertEqual((await self.start())["code"], code)
                    self.assertFalse(self.esl.sent(f"uuid_record {CALL} start"))
                    self.refuse = {}
                    await self.ctl.denials.connected()
                    self.assertIn(self.esl.vars[CALL][var], ("true", "off"))  # the dial plan follows it from now on
                    self.ctl.denials.forget(CALL)
                    self.assertEqual(self.files(), [])
                    self.assertEqual((await self.start())["code"], code)  # FreeSWITCH says so
                    del self.esl.vars[CALL][var]

    async def test_it_is_written_again_without_a_restart(self):
        self.refuse = {"uuid_exists": "true", f"uuid_setvar {CALL} zc_rec_optout": "-ERR temporary"}
        await self.opt_out()
        self.refuse = {}
        await asyncio.gather(*self.ctl.denials.tasks.values())
        self.assertEqual(self.esl.vars[CALL]["zc_rec_optout"], "true")

    async def test_the_rule_of_the_queue_ends_with_the_next_queue_and_the_opt_out_does_not(self):
        await self.queue("off")
        await self.queue("policy")
        self.assertTrue((await self.start())["ok"])
        await self.opt_out()
        await self.queue("off")
        await self.queue("policy")
        self.assertEqual((await self.start())["code"], "caller_opted_out")

    def rule(self):
        """What the dial plan reads (record_xml in pbx-provisioner): only these two, or nothing, allow a recording."""
        v = self.esl.vars[CALL]
        return v.get("zc_rec_optout") != "true" and v.get("zc_queue_recording", "policy") in ("policy", "opt_out")

    async def test_nothing_that_is_refused_allows_a_recording(self):
        for name, steps, code in (("off", ["off"], "queue_no_record"), ("moved to off", ["policy", "off"], "queue_no_record"),
                                  ("opted out", ["opt_out", "9"], "caller_opted_out"),
                                  ("opted out and moved", ["opt_out", "9", "policy"], "caller_opted_out")):
            for all_writes in (True, False):  # from the first one, or only from the last step on
                with self.subTest(name, all_writes=all_writes):
                    self.esl.vars[CALL]["zc_queue_recording"] = "undecided"  # by the dial plan, at the entry of the queue
                    for i, step in enumerate(steps):
                        if all_writes or i == len(steps) - 1:
                            self.refuse = {"uuid_setvar": "-ERR temporary", "uuid_exists": "true"}
                        await (self.ctl.on_queue_dtmf(CALL, step) if step == "9" else self.queue(step))
                    await self.ctl.stop_queue_media(CALL)
                    self.assertFalse(self.rule())
                    await self.restart()
                    self.assertFalse(self.rule())
                    self.assertEqual((await self.start())["code"], code)
                    self.assertFalse(self.esl.sent(f"uuid_record {CALL} start"))
                    self.refuse = {}
                    self.ctl.denials.forget(CALL)
                    self.esl.vars[CALL].pop("zc_rec_optout", None)

    async def test_a_recording_is_allowed_when_the_caller_leaves_the_queue(self):
        for rec in ("policy", "opt_out"):
            for before in ("undecided", "off"):
                with self.subTest(rec=rec, before=before):
                    self.esl.vars[CALL]["zc_queue_recording"] = before
                    await self.queue(rec)
                    self.assertFalse(self.rule())
                    await self.ctl.stop_queue_media(CALL)
                    self.assertTrue(self.rule())

    async def test_a_restart_while_the_caller_waits(self):
        for rec, allowed in (("policy", True), ("opt_out", False)):  # the key may have been pressed meanwhile
            with self.subTest(rec=rec):
                await self.queue(rec)
                self.ctl.drop_queue_media(CALL)
                await self.restart()
                await self.ctl.stop_queue_media(CALL)
                self.assertEqual(self.rule(), allowed)
                self.assertEqual((await self.start())["ok"], allowed)
                for v in ("zen_recording", "zc_rec_state"):
                    self.esl.vars[CALL].pop(v, None)

    async def test_recording_by_hand_while_the_caller_waits(self):
        self.esl.vars[CALL]["zc_queue_recording"] = "undecided"
        self.assertEqual((await self.start())["code"], "failed")
        await self.queue("policy")
        self.assertTrue((await self.start())["ok"])

    async def test_a_queue_that_refuses_the_caller_leaves_no_rule(self):
        for denied in (False, True):
            self.esl.vars[CALL]["zc_queue_recording"] = "undecided"
            if denied:
                await self.queue("off")
                self.esl.vars[CALL]["zc_queue_recording"] = "undecided"
            with mock.patch.object(self.ctl, "request_enqueue", mock.AsyncMock(
                    return_value={"ok": False, "code": "no_agents", "fallback": {"type": "extension", "value": "1001"}})):
                await self.ctl.on_queue({"variable_zc_tenant_id": TID, "Unique-ID": CALL, "variable_zc_queue": "8001"})
            self.assertEqual(self.rule(), not denied)
            self.assertTrue(self.esl.sent(f"uuid_transfer {CALL} 1001 "))

    async def test_a_queue_without_media_records(self):
        self.esl.vars[CALL]["zc_queue_recording"] = "undecided"
        self.assertTrue((await self.ctl.queue_media(TID, CALL, {"ok": True}))["ok"])
        await self.ctl.stop_queue_media(CALL)
        self.assertTrue(self.rule())

    async def test_a_next_queue_that_is_not_stored_changes_nothing(self):
        await self.queue("off")
        self.refuse = {f"uuid_setvar {CALL} zc_queue_recording policy": "-ERR temporary"}
        await self.queue("policy")
        await self.ctl.stop_queue_media(CALL)
        self.assertEqual((await self.start())["code"], "queue_no_record")

    async def test_a_recording_that_the_dial_plan_starts_all_the_same_is_stopped(self):
        await self.opt_out()
        await self.settle()
        other = self.PATH.replace(CALL, "message-1")
        self.running = {CALL: [self.PATH, other]}
        for reply in ("-ERR temporary", TimeoutError()):
            self.refuse = {f"uuid_record {CALL} stop": reply, "uuid_exists": "true"}
            for path in (self.PATH, other):
                await self.ctl.on_event({"Event-Name": "RECORD_START", "Unique-ID": CALL, "Record-File-Path": path})
            await self.settle()
            self.assertEqual(self.running[CALL], [self.PATH, other])
        self.refuse = {}
        await self.settle()
        self.assertEqual((self.running[CALL], self.esl.vars[CALL]["zc_rec_state"]), ([other], "stopped"))
        self.assertFalse(self.esl.sent("uuid_kill"))

    async def test_after_a_restart_the_variable_on_the_call_is_enough(self):
        self.running = {CALL: [self.PATH]}
        for var, val in (("zc_rec_optout", "true"), ("zc_queue_recording", "off")):
            self.running = {CALL: [self.PATH]}
            await self.ctl.on_event({"Event-Name": "RECORD_START", "Unique-ID": CALL, "Record-File-Path": self.PATH, f"variable_{var}": val})
            await self.settle()
            self.assertEqual(self.running, {CALL: []})

    async def test_what_runs_already_is_stopped_on_both_legs(self):
        far = self.PATH.replace(CALL, self.OTHER)
        for rule in (self.opt_out, lambda: self.queue("off")):
            self.running = {CALL: [self.PATH], self.OTHER: [far]}
            self.esl.vars[CALL]["bridge_uuid"] = self.OTHER
            await rule()
            await self.settle()
            self.assertEqual(self.running, {CALL: [], self.OTHER: []})
        self.running = {CALL: [self.PATH]}
        await self.queue("policy")
        await self.settle()

    async def test_a_recorded_leg_that_the_caller_is_connected_to(self):
        far = self.PATH.replace(CALL, self.OTHER)
        await self.opt_out()
        await self.settle()
        for a, b in ((CALL, self.OTHER), (self.OTHER, CALL)):
            self.running = {self.OTHER: [far]}
            await self.ctl.on_event({"Event-Name": "CHANNEL_BRIDGE", "Unique-ID": a, "Bridge-A-Unique-ID": a, "Bridge-B-Unique-ID": b})
            await self.settle()
            self.assertEqual(self.running, {self.OTHER: []})
        self.esl.vars[self.OTHER] = {"zc_tenant_id": TID, "bridge_uuid": CALL}
        rep = await self.ctl.recording(TID, {"call_id": self.OTHER, "action": "start"})
        self.assertEqual((rep["ok"], rep["code"]), (False, "caller_opted_out"))

    async def test_an_unknown_other_leg_means_no_recording(self):
        self.refuse = {f"uuid_getvar {CALL} bridge_uuid": "-ERR temporary"}
        self.assertEqual((await self.start())["code"], "failed")
        self.assertFalse(self.esl.sent(f"uuid_record {CALL} start"))

    async def test_calls_without_a_rule_are_left_alone(self):
        far = self.PATH.replace(CALL, self.OTHER)
        self.running = {CALL: [self.PATH], self.OTHER: [far]}
        await self.queue("opt_out")
        await self.ctl.on_event({"Event-Name": "RECORD_START", "Unique-ID": CALL, "Record-File-Path": self.PATH})
        await self.ctl.on_event({"Event-Name": "CHANNEL_BRIDGE", "Unique-ID": CALL, "Bridge-A-Unique-ID": CALL, "Bridge-B-Unique-ID": self.OTHER})
        await self.ctl.denials.connected()
        await self.settle()
        self.assertEqual(self.running, {CALL: [self.PATH], self.OTHER: [far]})

    async def test_one_that_began_while_this_service_was_away_is_stopped(self):
        self.refuse = {"uuid_exists": "true", f"uuid_setvar {CALL} zc_rec_optout": "-ERR temporary"}
        await self.opt_out()
        await self.settle()
        await self.restart()
        self.running = {CALL: [self.PATH]}
        await self.ctl.denials.connected()
        await self.settle()
        self.assertEqual(self.running, {CALL: []})

    async def test_only_one_file_for_a_leg_also_after_midnight(self):
        self.esl.vars[CALL]["zen_recording"] = self.PATH.replace("20261222", "20261221")
        rep = await self.start()
        self.assertEqual((rep["ok"], rep["already"], rep["path"]), (True, True, f"acme.test/20261221/{CALL}.wav"))
        self.assertFalse(self.esl.sent(f"uuid_record {CALL} start"))

    async def test_a_damaged_list_of_holders_ends_no_payment(self):
        for name in ("zc_pci_by", "zc_pci_legs"):
            for value in (f"{CALL},broken", CALL[:12], " ", "_undef_x"):
                with self.subTest(name=name, value=value):
                    self.refuse = {"uuid_exists": "true", f"uuid_getvar {CALL} {name}": value}
                    with self.assertRaises(RuntimeError):
                        await self.ctl.noted_legs(CALL, name)

    async def test_a_call_that_is_over_is_forgotten(self):
        self.refuse = {"uuid_exists": "true", f"uuid_setvar {CALL} zc_rec_optout": "-ERR temporary"}
        await self.opt_out()
        await self.ctl.on_event({"Event-Name": "CHANNEL_HANGUP_COMPLETE", "Unique-ID": CALL})
        self.assertEqual((self.ctl.denials.calls, self.files()), ({}, []))
        await self.opt_out()
        await self.restart()
        self.refuse = {f"uuid_setvar {CALL} zc_rec_optout": "-ERR No such channel!", "uuid_exists": "false"}
        await self.ctl.denials.connected()
        self.assertEqual((self.ctl.denials.calls, self.files()), ({}, []))

    async def test_a_call_whose_hangup_was_missed_is_forgotten(self):
        for confirmed in (True, False):
            self.refuse = {} if confirmed else {"uuid_setvar": "-ERR temporary", "uuid_exists": "true"}
            await self.opt_out()
            await self.settle()
            self.refuse = {"uuid_exists": "false", f" {CALL} ": "-ERR No such channel!", "show channels": '{"row_count":0}'}
            await self.ctl.denials.connected()  # the same process, after its event socket was lost
            self.assertEqual((self.ctl.denials.calls, self.files()), ({}, []))

    def joined(self, leg, other):
        """Connect the caller, as FreeSWITCH does: it runs the command on the caller's leg, and the innermost part first."""
        own = self.esl.vars[leg] | {"uuid": leg, "bridge_uuid": other}

        def run(m):
            if not m[2]:
                return own.get(m[1], "")
            if m[1] == "cond":
                left, right, yes, no = re.fullmatch(r"(\S+) == (\S+) \? (\S+) : (\S+)", m[3]).groups()
                return yes if left == right else no
            u, *args = m[3].split(" ")
            if u not in self.esl.vars:
                return "-ERR No such channel!"
            if m[1] == "uuid_getvar":
                return self.esl.vars[u].get(args[0], "_undef_")
            if m[1] == "uuid_setvar":
                self.esl.vars[u][args[0]] = args[1]
            else:
                self.assertEqual((m[1], args[0]), ("uuid_record", "stop"))
                self.stopped.append((u, args[1]))
            return "+OK"
        cmd, n, self.stopped = own.get(pc.denials.JOINED, ""), 1, []
        while n:
            cmd, n = re.subn(r"\$\{(\w+)(\(([^${}()]*)\))?\}", run, cmd)
        self.assertNotIn("$", cmd)
        return self.stopped

    async def test_freeswitch_itself_stops_the_recording_of_a_leg_the_caller_is_connected_to(self):
        name, path = pc.denials.JOINED, self.PATH.replace(CALL, self.OTHER)
        colleague = {"zc_tenant_id": TID, "zen_recording": path}

        def stops():
            self.esl.vars[self.OTHER] = dict(colleague)
            stopped, state = self.joined(CALL, self.OTHER), self.esl.vars[self.OTHER].get("zc_rec_state")
            self.assertEqual((stopped, state), ([(self.OTHER, path)], "stopped") if stopped else ([], None))
            self.esl.vars[self.OTHER] = {"zc_tenant_id": TID}  # one that is not recorded
            self.joined(CALL, self.OTHER)
            self.assertNotIn("zc_rec_state", self.esl.vars[self.OTHER])
            return bool(stopped)
        self.assertFalse(stops())
        await self.queue("off")
        self.assertTrue(stops())
        self.esl.vars[CALL]["zc_queue_recording"] = "undecided"  # the dial plan, at the next queue
        self.assertTrue(stops())
        self.refuse = {f"uuid_setvar {CALL} {name}": "-ERR temporary", "uuid_exists": "true"}
        await self.queue("opt_out")  # a queue that records: nothing has to be removed for it
        self.assertFalse(stops())
        await self.ctl.stop_queue_media(CALL)
        self.assertEqual((self.esl.vars[CALL]["zc_queue_recording"], stops()), ("opt_out", False))
        self.refuse = {}
        await self.queue("opt_out")
        await self.ctl.on_queue_dtmf(CALL, "9")
        await self.settle()
        self.assertTrue(stops())
        await self.queue("off")
        await self.queue("policy")
        self.assertTrue(stops())  # the opt-out stays

    async def test_a_hangup_or_a_new_queue_while_the_socket_comes_back(self):
        other = "dddddddd-0000-4000-8000-000000000004"
        for change in (lambda: self.ctl.denials.forget(CALL), lambda: self.ctl.denials.allow_queue(CALL)):
            await self.queue("off")
            await self.settle()
            self.ctl.denials.calls[other] = {pc.denials.OPT_OUT: True}
            self.esl.vars[other] = {"zc_tenant_id": TID}
            real = self.ctl.denials.over

            async def over(leg):
                if leg == CALL:
                    change()
                return False
            self.ctl.denials.over = over
            await self.ctl.denials.connected()
            self.ctl.denials.over = real
            self.assertEqual(self.ctl.denials.calls.get(CALL, {}).get(pc.denials.OPT_OUT), None)
            self.assertEqual(self.esl.vars[other]["zc_rec_optout"], "true")  # the next call is not forgotten over it
            self.ctl.denials.forget(other)

    async def test_the_command_is_set_again_when_it_was_refused_or_lost(self):
        name = pc.denials.JOINED
        self.refuse = {f"uuid_setvar {CALL} {name}": "-ERR temporary", "uuid_exists": "true"}
        await self.queue("off")
        self.assertNotIn(name, self.esl.vars[CALL])
        self.refuse = {}
        await self.settle()
        self.assertEqual(self.esl.vars[CALL].pop(name), pc.denials.STOP)
        await self.ctl.denials.connected()  # known here, and confirmed before
        self.assertEqual(self.esl.vars[CALL].pop(name), pc.denials.STOP)
        self.ctl.denials = pc.denials.Denials(self.ctl, pc.DENIED_DIR / "gone")
        await self.ctl.denials.connected()  # only FreeSWITCH knows it
        self.assertEqual(self.esl.vars[CALL][name], pc.denials.STOP)

    async def test_a_recording_that_begins_on_an_agents_leg(self):
        path = self.PATH.replace(CALL, self.OTHER)
        self.ctl.agent_legs[self.OTHER] = {"call_id": CALL, "extension": "1001", "joined": True, "answered": True, "tid": TID}
        self.esl.vars[self.OTHER] = {"zc_tenant_id": TID}
        self.running[self.OTHER] = [path]
        await self.ev("RECORD_START", self.OTHER, variable_zc_rec_optout="true", **{"Record-File-Path": path})
        await self.settle()
        self.assertEqual(self.running[self.OTHER], [])
        self.ctl.on_record_start = mock.AsyncMock()
        await self.ev("RECORD_START", self.OTHER, variable_zc_pci_paused="true", **{"Record-File-Path": path})
        self.ctl.on_record_start.assert_awaited_once_with(self.OTHER, path)

    async def test_a_damaged_file_means_no_recording_and_hides_no_other(self):
        pc.DENIED_DIR.mkdir(parents=True)
        for raw in (b"", b"\xff\x81", b"zc_queue_recording zc_rec_opto"):
            with self.subTest(raw=raw):
                (pc.DENIED_DIR / f"{CALL}.denied").write_bytes(raw)
                (pc.DENIED_DIR / f"{self.OTHER}.denied").write_text("zc_queue_recording")
                (pc.DENIED_DIR / "notes.denied").write_text("zc_rec_optout")
                await self.restart()
                self.assertEqual((self.ctl.denials.reason(self.OTHER), self.ctl.denials.reason("notes")), ("queue_no_record", None))
                await self.queue("policy")
                await self.ctl.stop_queue_media(CALL)
                self.assertEqual((await self.start())["code"], "caller_opted_out")

    async def test_a_rule_that_only_freeswitch_has_left(self):
        far = self.PATH.replace(CALL, self.OTHER)
        self.esl.vars[self.OTHER] = {"zc_tenant_id": TID, "bridge_uuid": CALL}
        for var, val, code in (("zc_rec_optout", "true", "caller_opted_out"), ("zc_queue_recording", "off", "queue_no_record")):
            with self.subTest(var=var):
                self.esl.vars[CALL][var] = val
                rep = await self.ctl.recording(TID, {"call_id": self.OTHER, "action": "start"})
                self.assertEqual((rep["ok"], rep["code"]), (False, code))
                await self.ctl.denials.connected()  # a new start, without its files: from now on it is known here
                self.running = {self.OTHER: [far]}
                await self.ctl.on_event({"Event-Name": "CHANNEL_BRIDGE", "Unique-ID": CALL, "Bridge-A-Unique-ID": CALL,
                                         "Bridge-B-Unique-ID": self.OTHER})
                await self.settle()
                self.assertEqual((self.running, self.files()), ({self.OTHER: []}, [f"{CALL}.denied"]))
                self.ctl.denials.forget(CALL)
                del self.esl.vars[CALL][var]

    async def test_who_a_leg_was_connected_to_before_does_not_count(self):
        third = "cccccccc-0000-4000-8000-000000000003"
        await self.ctl.denials.deny(self.OTHER, "zc_rec_optout")
        for name, far, exists, allowed in (("connected", {"bridge_uuid": CALL}, "true", False), ("bond both ways", {"signal_bond": CALL}, "true", False),
                                           ("gone on", {"signal_bond": third, "bridge_uuid": CALL}, "true", True), ("over", None, "false", True)):
            with self.subTest(name):
                self.esl.vars[CALL]["signal_bond"] = self.OTHER
                self.esl.vars[self.OTHER] = dict(far or {})
                self.refuse = {"uuid_exists": exists} | ({} if far else {f"uuid_getvar {self.OTHER} ": "-ERR No such channel!"})
                self.assertEqual((await self.start())["ok"], allowed)
                for v in ("zen_recording", "zc_rec_state"):
                    self.esl.vars[CALL].pop(v, None)
        self.refuse = {}
        self.esl.vars[CALL] |= {"signal_bond": third, "bridge_uuid": self.OTHER}
        self.esl.vars[third] = {"signal_bond": CALL, "bridge_uuid": CALL}
        self.assertEqual(await self.ctl.connected_to(CALL), third)

    async def test_the_recording_of_a_leg_that_the_caller_has_left_goes_on(self):
        """Measured on FreeSWITCH: a caller sent back to waiting keeps bridge_uuid, and only signal_bond is cleared."""
        third = "cccccccc-0000-4000-8000-000000000003"
        self.esl.vars[CALL] |= {"bridge_uuid": self.OTHER}
        self.esl.vars[self.OTHER] = {"zc_tenant_id": TID, "signal_bond": third, "bridge_uuid": third}
        self.esl.vars[third] = {"zc_tenant_id": TID, "signal_bond": self.OTHER, "bridge_uuid": self.OTHER}
        self.running = {u: [self.PATH.replace(CALL, u)] for u in (CALL, self.OTHER, third)}
        await self.opt_out()
        await self.settle()
        await self.restart()
        await self.ctl.denials.connected()
        await self.settle()
        self.assertEqual({u: len(p) for u, p in self.running.items()}, {CALL: 0, self.OTHER: 1, third: 1})
        self.assertTrue((await self.ctl.recording(TID, {"call_id": self.OTHER, "action": "start"}))["ok"])
        self.ctl.calls.pop(CALL, None)  # nor do the commands of that agent's desktop reach the caller any more
        with mock.patch.object(self.ctl, "own_extension", mock.AsyncMock(return_value="1001")):
            self.assertNotIn("1001", await self.ctl.call_parties(TID, CALL))
            self.assertIn("1001", await self.ctl.call_parties(TID, third))


class BothLegs(StartsMuted):
    """A payment reaches every leg of the call, also after a transfer, and there can be one on each leg."""
    THIRD = "cccccccc-0000-4000-8000-000000000003"
    SUP = "dddddddd-0000-4000-8000-000000000004"

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.streams, self.posts = [], []
        for u in (self.OTHER, self.THIRD):
            self.esl.vars[u] = {"zc_tenant_id": TID}
        self.bond(CALL, self.OTHER)
        self.ctl.monitors.adopted = True

        async def gw(method, path, body=None):
            if path == "/stats":
                return 200, {"streams": self.streams}
            self.posts.append(path)
            return (201 if path == "/streams" else 200), {"ok": True}
        self.ctl.gw = gw

    def bond(self, a, b):
        self.esl.vars[a]["signal_bond"], self.esl.vars[b]["signal_bond"] = b, a

    def records(self, leg):
        path = REC.replace(CALL, leg)
        self.esl.vars[leg] |= {"zen_recording": path, "zc_rec_state": "recording"}
        return path

    def supervisor(self, call_id, target):
        self.ctl.monitors.live["m1"] = m = {
            "tid": TID, "call_id": call_id, "target": target, "legs": {self.SUP}, "leg": self.SUP, "supervisor": "1009", "agent": "1001",
            "mode": "listen", "state": "active", "pause": False, "silent": False, "job": False,
            "done": asyncio.get_running_loop().create_future()}
        return m

    async def pay(self, on, leg=CALL):
        rep = await self.ctl.payment_step(TID, {"call_id": leg}, on)
        await asyncio.gather(*self.ctl.saying.values())
        return rep

    def told(self, leg):
        return [(d["paused"], d["confirmed"]) for d in self.events("payment_pause") if d["call_id"] == leg]

    def markers(self, *legs):
        return [self.marker(u) for u in legs]

    def restart(self):
        for d in (self.ctl.paying, self.ctl.payment_peers, self.ctl.bridged_to, self.ctl.calls, self.ctl.streams):
            d.clear()

    async def test_what_runs_on_the_next_leg_is_hidden_after_a_transfer(self):
        self.assertTrue((await self.pay(True))["ok"])
        path, sup = self.records(self.THIRD), self.supervisor(self.THIRD, self.THIRD)
        sup["peer"] = CALL
        self.streams = [{"stream_id": SID, "call_id": self.THIRD}]
        self.bond(CALL, self.THIRD)
        await self.ctl.payment_follows(CALL, self.THIRD)
        self.assertEqual(self.marker(self.THIRD), "true")
        self.assertTrue(self.esl.sent(f"uuid_record {self.THIRD} mask {path}"))
        self.assertEqual((self.posts, sup["silent"]), ([f"/streams/{SID}/pause"], True))
        self.assertTrue((await self.pay(False))["ok"])
        self.assertEqual(self.markers(CALL, self.OTHER, self.THIRD), ["false"] * 3)
        self.assertTrue(self.esl.sent(f"uuid_record {self.THIRD} unmask {path}"))
        self.assertEqual((self.posts[-1], sup["silent"]), (f"/streams/{SID}/resume", False))

    async def test_a_transfer_that_was_missed_is_found_when_the_socket_is_back(self):
        await self.pay(True)
        path = self.records(self.THIRD)
        self.restart()
        self.bond(CALL, self.THIRD)
        self.assertTrue(await self.ctl.check_call_recordings(CALL))
        self.assertTrue(self.esl.sent(f"uuid_record {self.THIRD} mask {path}"))
        self.assertTrue((await self.pay(False))["ok"])
        self.assertEqual(self.markers(CALL, self.OTHER, self.THIRD), ["false"] * 3)

    async def ends(self, leg):
        """That leg hangs up, and FreeSWITCH does not know it any more."""
        self.refuse = {f"uuid_getvar {leg}": "-ERR No such channel!", f"uuid_setvar {leg}": "-ERR No such channel!",
                       f"uuid_exists {leg}": "false", "uuid_exists": "true"}
        await self.ctl.on_event({"Event-Name": "CHANNEL_HANGUP_COMPLETE", "Unique-ID": leg, "variable_zc_tenant_id": TID})

    def hook(self, leg):
        """What FreeSWITCH does by itself when it connects this leg (execute_on_pre_bridge)."""
        run, peer = self.esl.vars[leg]["execute_on_pre_bridge"], self.esl.vars[leg]["signal_bond"]
        self.assertEqual(run, "eval ${uuid_setvar(${bridge_uuid} zc_pci_paused true)}${uuid_setvar(${bridge_uuid} zc_pci_joined true)}"
                              "${uuid_record(${bridge_uuid} mask ${uuid_getvar(${bridge_uuid} zen_recording)})}")
        self.esl.vars[peer] |= {"zc_pci_paused": "true", "zc_pci_joined": "true"}

    async def test_a_leg_connected_while_this_service_was_down_opens_again_after_the_payment(self):
        await self.pay(True)
        path = self.records(self.THIRD)
        self.bond(CALL, self.THIRD)
        self.hook(CALL)
        self.restart()
        for u in (self.THIRD, CALL):
            self.assertTrue(await self.ctl.check_call_recordings(u))
        self.assertEqual(self.esl.vars[CALL]["zc_pci_owner"], "true")
        self.assertNotIn("zc_pci_owner", self.esl.vars[self.THIRD])
        self.assertTrue((await self.pay(False))["ok"])
        self.assertEqual(self.markers(CALL, self.OTHER, self.THIRD), ["false"] * 3)
        self.assertTrue(self.esl.sent(f"uuid_record {self.THIRD} unmask {path}"))
        self.assertFalse([k for v in self.esl.vars.values() for k in v if k in ("execute_on_pre_bridge", "zc_pci_joined")])

    async def test_the_customer_goes_on_with_the_payment_and_not_the_colleague(self):
        """Attended transfer of a call that the agent placed, to a colleague who had rung the agent: neither leg rang a phone."""
        for down in (False, True):
            for order in ((self.OTHER, self.THIRD), (self.THIRD, self.OTHER)):
                with self.subTest(down=down, first=order[0]):
                    self.refuse = {"uuid_exists": "true"}
                    self.bond(CALL, self.OTHER)
                    self.assertTrue((await self.pay(True))["ok"])
                    path = self.records(self.THIRD)
                    self.bond(self.OTHER, self.THIRD)
                    self.hook(self.OTHER)
                    if down:
                        self.restart()
                        await self.ends(CALL)
                        for u in order:
                            self.assertTrue(await self.ctl.check_call_recordings(u))
                    else:
                        with mock.patch.object(pc.asyncio, "sleep", lambda _s: self.ends(CALL)):
                            await self.ctl.payment_follows(*order)
                    self.assertEqual(self.esl.vars[self.OTHER].get("zc_pci_owner"), "true")
                    self.assertNotIn("zc_pci_owner", self.esl.vars[self.THIRD])
                    self.assertTrue((await self.pay(False, self.OTHER))["ok"])
                    self.assertEqual(self.markers(self.OTHER, self.THIRD), ["false", "false"])
                    self.assertTrue(self.esl.sent(f"uuid_record {self.THIRD} unmask {path}"))
                    self.esl.cmds.clear()
                    for u in (CALL, self.OTHER, self.THIRD):
                        self.esl.vars[u] = {"zc_tenant_id": TID}
                    self.restart()

    async def test_a_leg_that_two_payments_hold_stays_hidden_until_the_last_one_ends(self):
        """The agent's phone goes from one customer to another while both pay, and the event of that connection may not come."""
        fourth = "dddddddd-0000-4000-8000-000000000009"
        for hook in (False, True):
            for restart in (False, True):
                for apart in (False, True):  # the shared leg has left both since: only its own note says who holds it
                    for first, last in ((CALL, self.THIRD), (self.THIRD, CALL)):
                        with self.subTest(hook=hook, restart=restart, apart=apart, first=first):
                            for u in (CALL, self.OTHER, self.THIRD, fourth):
                                self.esl.vars[u] = {"zc_tenant_id": TID}
                            self.restart()
                            self.bond(CALL, self.OTHER)
                            path = self.records(self.OTHER)
                            self.streams = [{"stream_id": SID, "call_id": self.OTHER}]
                            self.assertTrue((await self.pay(True))["ok"])
                            for k in ("signal_bond", "bridge_uuid"):
                                self.esl.vars[CALL].pop(k, None)
                            self.bond(self.OTHER, self.THIRD)
                            self.esl.vars[self.OTHER]["bridge_uuid"], self.esl.vars[self.THIRD]["bridge_uuid"] = self.THIRD, self.OTHER
                            if hook:
                                self.hook(self.OTHER)
                            self.assertTrue((await self.pay(True, self.THIRD))["ok"])
                            if apart:
                                for u in (self.OTHER, self.THIRD):
                                    del self.esl.vars[u]["bridge_uuid"], self.esl.vars[u]["signal_bond"]
                            if restart:
                                self.restart()
                            self.posts.clear()
                            self.esl.cmds.clear()
                            await self.pay(False, first)
                            self.assertEqual(self.markers(self.OTHER, last), ["true", "true"])
                            self.assertNotIn(f"/streams/{SID}/resume", self.posts)
                            self.assertFalse(self.esl.sent(f"uuid_record {self.OTHER} unmask"))
                            self.assertTrue((await self.pay(False, last))["ok"])
                            self.assertEqual(self.markers(CALL, self.OTHER, self.THIRD), ["false"] * 3)
                            self.assertIn(f"/streams/{SID}/resume", self.posts)
                            self.assertTrue(self.esl.sent(f"uuid_record {self.OTHER} unmask {path}"))
                            self.assertFalse([k for v in self.esl.vars.values() for k in v
                                              if k in ("zc_pci_by", "zc_pci_legs", "zc_pci_owner", "zc_pci_joined")])

    async def test_a_leg_connected_to_one_that_another_payment_holds_stays_hidden(self):
        fourth = "dddddddd-0000-4000-8000-000000000009"
        self.esl.vars[fourth] = {"zc_tenant_id": TID}
        await self.pay(True)
        self.bond(self.OTHER, self.THIRD)
        await self.pay(True, self.THIRD)  # both hold OTHER
        del self.esl.vars[CALL]["signal_bond"], self.esl.vars[self.THIRD]["signal_bond"]
        self.bond(self.OTHER, fourth)
        with mock.patch.object(pc, "OWN_TRIES", 0):
            await self.ctl.payment_follows(self.OTHER, fourth)
        self.assertTrue((await self.pay(False))["ok"])
        self.assertEqual(self.markers(CALL, self.OTHER, self.THIRD, fourth), ["false", "true", "true", "true"])
        self.assertTrue((await self.pay(False, self.THIRD))["ok"])
        self.assertEqual(self.markers(CALL, self.OTHER, self.THIRD, fourth), ["false"] * 4)

    async def test_a_leg_that_freeswitch_marked_opens_with_the_payment_before_its_event_comes(self):
        await self.pay(True)
        path = self.records(self.THIRD)
        self.bond(CALL, self.THIRD)
        self.esl.vars[CALL]["bridge_uuid"], self.esl.vars[self.THIRD]["bridge_uuid"] = self.THIRD, CALL
        self.hook(CALL)
        self.assertTrue((await self.pay(False))["ok"])
        self.assertEqual(self.markers(CALL, self.OTHER, self.THIRD), ["false"] * 3)
        self.assertTrue(self.esl.sent(f"uuid_record {self.THIRD} unmask {path}"))

    async def test_a_payment_does_not_end_while_the_holders_of_a_leg_are_not_known(self):
        await self.pay(True)
        self.refuse = {"uuid_exists": "true", f"uuid_getvar {self.OTHER} zc_pci_by": "-ERR no reply"}
        rep = await self.pay(False)
        self.assertEqual((rep["ok"], rep["failed"]), (False, ["leg"]))
        self.assertEqual(self.markers(CALL, self.OTHER), ["true", "true"])

    async def test_who_listens_to_a_leg_is_guarded_by_freeswitch_itself(self):
        """What FreeSWITCH runs when it connects that leg, also while this service is down (execute_on_pre_bridge_*)."""
        self.esl.vars[self.THIRD]["read_rate"] = "8000"
        sup = self.supervisor(self.THIRD, self.THIRD)
        paid = "${uuid_getvar(${bridge_uuid} zc_pci_paused)}"
        self.assertTrue(await self.ctl.monitors.attach(sup))
        name = f"execute_on_pre_bridge_{self.SUP}"
        self.assertTrue(self.esl.vars[self.THIRD][name].startswith(
            "eval ${uuid_transfer(${cond(" + paid + f" == true ? {self.SUP} : none)}} playback:silence_stream://-1 inline)}}"))
        sent = [c for c in self.esl.cmds if name in c or c.startswith(f"uuid_transfer {self.SUP} eavesdrop")]
        self.assertTrue(name in sent[0] and "eavesdrop" in sent[1])  # before anything is heard
        await self.ctl.monitors.end("m1", sup, "stopped")
        self.assertNotIn(name, self.esl.vars[self.THIRD])

        async def gw(_method, path, _body=None):
            return (201, {"stream_id": SID}) if path == "/streams" else (200, {"streams": []})
        self.ctl.gw = gw
        self.esl.cmds.clear()
        rep = await self.ctl.media_stream_start(TID, {"call_id": self.THIRD, "mode": "listen", "legs": "both", "url": "ws://127.0.0.1:9/x",
                                                      "sample_rate": 8000})
        self.assertTrue(rep["ok"], rep)
        leg = next(iter(self.ctl.stream_legs))
        name = f"execute_on_pre_bridge_{leg}"
        self.assertEqual(self.esl.vars[self.THIRD][name],
                         "eval ${uuid_kill(${cond(" + paid + "${zc_pci_by} == true ? " + leg + " : none)})}")
        self.assertLess(self.esl.cmds.index(self.esl.sent(f"uuid_setvar {self.THIRD} {name}")[0]),
                        self.esl.cmds.index(self.esl.sent("originate")[0]))
        await self.ctl.on_stream_leg_end({"Unique-ID": leg})
        self.assertNotIn(name, self.esl.vars[self.THIRD])

    async def test_nobody_listens_without_that_guard(self):
        sup = self.supervisor(self.THIRD, self.THIRD)
        self.refuse = {f"uuid_setvar {self.THIRD} execute_on_pre_bridge_": "-ERR refused"}
        with self.assertRaises(RuntimeError):
            await self.ctl.monitors.attach(sup)
        self.assertFalse(self.esl.sent("uuid_transfer"))
        rep = await self.ctl.media_stream_start(TID, {"call_id": self.THIRD, "mode": "listen", "legs": "both", "url": "ws://127.0.0.1:9/x",
                                                      "sample_rate": 8000})
        self.assertFalse(rep["ok"])
        self.assertFalse(self.esl.sent("originate"))

    async def test_two_payments_end_with_the_last_one(self):
        for restarted in (False, True):
            for first, last in ((CALL, self.OTHER), (self.OTHER, CALL)):
                with self.subTest(restarted=restarted, first=first):
                    path = self.records(self.OTHER)
                    sup = self.supervisor(CALL, self.OTHER)
                    self.streams = [{"stream_id": SID, "call_id": self.OTHER}]
                    self.assertTrue((await self.pay(True))["ok"])
                    self.assertTrue((await self.pay(True, self.OTHER))["ok"])
                    if restarted:
                        self.restart()
                        for u in (CALL, self.OTHER):
                            self.assertTrue(await self.ctl.check_call_recordings(u))
                    self.esl.cmds.clear()
                    self.js.events.clear()
                    self.posts.clear()
                    for _ in range(2):  # asked again it says the same
                        rep = await self.pay(False, first)
                        self.assertEqual((rep["code"], rep["failed"]), ("still_paused", ["other_payment"]))
                    self.assertEqual(self.markers(CALL, self.OTHER), ["true", "true"])
                    self.assertEqual((self.esl.sent("uuid_record"), self.posts, sup["silent"], self.told(first)), ([], [], True, []))
                    self.assertTrue((await self.pay(False, last))["ok"])
                    self.assertEqual(self.markers(CALL, self.OTHER), ["false", "false"])
                    self.assertTrue(self.esl.sent(f"uuid_record {self.OTHER} unmask {path}"))
                    self.assertEqual((self.posts, sup["silent"]), ([f"/streams/{SID}/resume"], False))
                    self.assertEqual((self.told(first), self.told(last)), ([(False, True)], [(False, True)]))
                    self.assertEqual((self.ctl.paying, self.ctl.payment_peers), ({}, {}))
                    self.assertFalse([k for u in (CALL, self.OTHER) for k in self.esl.vars[u] if k in ("zc_pci_owner", "zc_pci_legs")])

    async def test_a_leg_that_is_paid_on_in_another_call_stays_hidden(self):
        path, sup = self.records(self.OTHER), self.supervisor(CALL, self.OTHER)
        await self.pay(True)
        self.esl.vars[CALL].pop("signal_bond")
        self.bond(self.OTHER, self.THIRD)
        self.assertTrue((await self.pay(True, self.OTHER))["ok"])
        self.assertTrue((await self.pay(False))["ok"])
        self.assertEqual(self.markers(CALL, self.OTHER, self.THIRD), ["false", "true", "true"])
        self.assertEqual((self.esl.sent(f"uuid_record {self.OTHER} unmask"), sup["silent"]), ([], True))
        self.assertTrue((await self.pay(False, self.OTHER))["ok"])
        self.assertTrue(self.esl.sent(f"uuid_record {self.OTHER} unmask {path}"))

    async def test_an_owner_that_is_not_known_shows_nothing(self):
        await self.pay(True)
        self.refuse = {f"uuid_getvar {self.OTHER} zc_pci_owner": "-ERR temporary", "uuid_exists": "true"}
        self.assertEqual((await self.pay(False))["code"], "still_paused")
        self.assertEqual(self.markers(CALL, self.OTHER), ["true", "true"])
        self.refuse = {}
        self.assertTrue((await self.pay(False))["ok"])

    async def test_payments_on_both_legs_at_once_do_not_wait_for_each_other(self):
        for on in (True, False):
            await asyncio.wait_for(asyncio.gather(self.pay(on), self.pay(on, self.OTHER)), 5)
        self.assertEqual(self.markers(CALL, self.OTHER), ["false", "false"])
        self.assertEqual((len(self.ctl.payment_locks), self.ctl.paying), (0, {}))

    async def test_a_stream_that_starts_on_the_other_leg_waits_for_the_payment(self):
        pausing, go_on, api = asyncio.Event(), asyncio.Event(), self.esl.api

        async def slow(cmd):
            if cmd == f"uuid_setvar {CALL} zc_pci_paused true":
                pausing.set()
                await go_on.wait()
            return await api(cmd)
        self.esl.api = slow
        pause = asyncio.create_task(self.pay(True))
        await pausing.wait()
        start = asyncio.create_task(self.ctl.media_stream_start(TID, {"call_id": self.OTHER, "mode": "listen", "url": "ws://127.0.0.1:9/x"}))
        await asyncio.sleep(0.02)
        self.assertEqual(self.posts, [])
        go_on.set()
        self.assertTrue((await pause)["ok"])
        self.assertTrue((await start)["ok"])
        self.assertEqual([p.rsplit("/", 1)[1] for p in self.posts], ["streams", "pause"])

    async def test_a_supervisor_whose_hangup_is_not_confirmed_is_said_for_either_leg(self):
        self.ctl.monitors.stopping[self.SUP] = (self.THIRD, self.OTHER)
        rep = await self.pay(True)
        self.assertEqual((rep["code"], rep["failed"]), ("monitored", ["supervisor"]))

    async def test_a_file_paused_by_hand_does_not_keep_another_one_silent(self):
        first, second = REC, REC.replace(".wav", "-2.wav")
        self.esl.vars[CALL]["zen_recording"] = first
        api = self.esl.api

        async def two(cmd):
            if cmd == f"uuid_buglist {CALL}":
                return "<media-bugs>" + "".join(f"<target>{f}</target>" for f in (first, second)) + "</media-bugs>"
            return await api(cmd)
        self.esl.api = two
        for by_hand_first in (True, False):  # before the payment, or during it
            with self.subTest(by_hand_first=by_hand_first):
                self.esl.vars[CALL]["zc_rec_state"] = "recording"
                self.esl.vars[CALL].pop("zc_rec_held", None)
                self.esl.vars[CALL]["zen_recording"] = first
                if not by_hand_first:
                    await self.pay(True)
                self.assertTrue((await self.ctl.recording(TID, {"call_id": CALL, "action": "pause"}))["ok"])
                self.esl.vars[CALL]["zen_recording"] = second  # a transfer began another file
                await self.pay(True)
                self.esl.cmds.clear()
                self.assertTrue((await self.pay(False))["ok"])
                self.assertEqual(self.esl.sent("uuid_record "), [f"uuid_record {CALL} unmask {second}"])


if __name__ == "__main__":
    unittest.main()
