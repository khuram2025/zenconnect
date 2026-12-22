"""Supervisor listen, whisper and barge in pbx-control (ADR 0060): who may be joined to what, the flags of each mode,
payments, ends and restarts. Fake event socket and fake NATS. tests/monitoring/lab.py proves the audio on a real
FreeSWITCH.

Run: python -m unittest -v test_monitor   (needs nats-py, as in the Dockerfile)
"""
import asyncio
import json
import unittest
import uuid

import monitor
import pbx_control as pc
from test_queue_parity import CALL, TID, Base

AGENT_LEG = "11111111-2222-4333-8444-555555555555"
MID = "22222222-2222-4333-8444-555555555555"
MID2 = "33333333-2222-4333-8444-555555555555"
OTHER = "7f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"


class Monitoring(Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.sent_events, self.channels = [], []
        self.broken = []  # (start of a command, reply or exception): what FreeSWITCH does not do as asked
        real = self.esl.api

        async def api(cmd):
            for prefix, reply in self.broken:
                if cmd.startswith(prefix):
                    self.esl.cmds.append(cmd)
                    if isinstance(reply, str):
                        return reply
                    raise reply()
            if cmd == "show channels as json":
                self.esl.cmds.append(cmd)
                return json.dumps({"rows": self.channels})
            if cmd.startswith("uuid_exists"):
                return "true" if cmd.split()[1] in self.esl.vars else "false"
            return await real(cmd)
        self.esl.api = api
        self.esl.monitor_jobs = []
        bgapi = self.esl.bgapi

        async def keep(cmd):
            self.esl.monitor_jobs.append(await bgapi(cmd))
            return self.esl.monitor_jobs[-1]
        self.esl.bgapi = keep

        async def core(tid, domain, event, data, _subject):
            self.sent_events.append((tid, f"{domain}.{event}", data))
        self.ctl.publish_core = core
        self.ctl.is_user = lambda dom, ext: dom == "acme.test" and ext in ("1001", "1002", "2001", "2002")
        c = pc.Call(TID, "inbound")
        c.peer_ext = "1001"
        self.ctl.calls[CALL] = c
        self.esl.vars[AGENT_LEG] = {"read_rate": "8000"}
        self.ctl.agent_legs[AGENT_LEG] = {"call_id": CALL, "extension": "1001", "joined": True, "tid": TID}
        self.wait = asyncio.wait
        self.addCleanup(setattr, monitor.asyncio, "wait", asyncio.wait)

        async def wait(futs, timeout=None, return_when=None):  # do not wait for a phone that does not exist
            await asyncio.sleep(0)
            return set(), set(futs)
        monitor.asyncio.wait = wait

    def req(self, **kw):
        return {"monitor_id": MID, "call_id": CALL, "agent_extension": "1001", "supervisor_extension": "2001", "mode": "listen",
                "notify_agent": True, **kw}

    async def start(self, **kw):
        return await self.ctl.monitors.start(TID, self.req(**kw))

    async def rings(self, mid=MID):
        """One of the supervisor's phones rings: FreeSWITCH made the channel and chose its id."""
        leg = str(uuid.uuid4())
        self.esl.vars[leg] = {}
        await self.ev("CHANNEL_CREATE", leg, variable_zc_monitor_id=mid)
        return leg

    async def job(self, result):
        """The originate job of the last session ends."""
        self.esl.monitor_jobs[-1].set_result(result)
        for _ in range(20):
            await asyncio.sleep(0)

    async def answered(self, mid=MID, leg=None):
        leg = leg or await self.rings(mid)
        await self.ev("CHANNEL_ANSWER", leg, variable_zc_monitor_id=mid)
        await self.job(f"+OK {leg}\n")
        return leg

    async def hung_up(self, leg, cause="NORMAL_CLEARING", mid=MID):
        self.esl.vars.pop(leg, None)
        await self.ev("CHANNEL_HANGUP_COMPLETE", leg, variable_zc_monitor_id=mid, **{"Hangup-Cause": cause})

    def states(self):
        return [(d["state"], d["mode"], d.get("reason")) for _, _, d in self.sent_events]

    async def test_listen_joins_the_agents_leg_and_nobody_hears_it(self):
        rep = await self.start()
        self.assertEqual((rep["ok"], rep["state"], rep["mode"]), (True, "ringing", "listen"))
        cmd, = self.esl.sent("bgapi originate")
        self.assertTrue(cmd.endswith("user/2001@acme.test &park()"))
        for v in ("eavesdrop_enable_dtmf=false", "process_cdr=false",
                  "absolute_codec_string=^^:PCMA:PCMU,"):
            self.assertIn(v, cmd)
        self.assertEqual(self.esl.sent("uuid_transfer"), [])
        leg = await self.answered()
        self.assertEqual((self.esl.vars[leg]["eavesdrop_whisper_aleg"], self.esl.vars[leg]["eavesdrop_whisper_bleg"]), ("false", "false"))
        self.assertEqual(self.esl.sent("uuid_transfer"), [f"uuid_transfer {leg} eavesdrop:{AGENT_LEG} inline"])
        self.assertEqual(self.states(), [("active", "listen", None)])
        self.assertEqual(self.sent_events[0][:2], (TID, "monitor.leg"))

    async def test_an_agent_with_two_phones_is_joined_on_the_one_that_answered(self):
        # One record for all phones of the agent; the phone that lost is listed first until its hangup arrives.
        lost, record = "44444444-2222-4333-8444-555555555555", {"call_id": CALL, "extension": "1001", "joined": True, "tid": TID, "winner": AGENT_LEG}
        self.esl.vars[lost] = {"read_rate": "48000"}
        self.ctl.agent_legs = {lost: record, AGENT_LEG: record}
        self.assertTrue((await self.start())["ok"])
        leg = await self.answered()
        self.assertEqual(self.esl.sent("uuid_transfer"), [f"uuid_transfer {leg} eavesdrop:{AGENT_LEG} inline"])
        await self.ev("CHANNEL_HANGUP_COMPLETE", lost)  # the losing phone's end is not the agent's end
        self.assertEqual(self.states(), [("active", "listen", None)])

    async def test_the_agent_hears_a_beep_only_when_told(self):
        await self.start()
        await self.answered()
        self.assertEqual(len(self.esl.sent(f"uuid_displace {AGENT_LEG} start tone_stream")), 1)
        await self.ctl.monitors.stop(TID, {"monitor_id": MID})
        await self.start(monitor_id=MID2, notify_agent=False)
        await self.answered(MID2)
        self.assertEqual(len(self.esl.sent("uuid_displace")), 1)

    async def test_the_supervisors_leg_is_not_a_call(self):
        await self.start()
        before = set(self.ctl.calls)
        await self.answered()
        self.assertEqual(set(self.ctl.calls), before)
        self.assertEqual(self.js.events, [])

    async def test_whisper_reaches_the_agent_and_barge_both(self):
        await self.start()
        self.assertEqual((await self.start(mode="barge"))["code"], "not_answered")
        leg = await self.answered()
        self.assertTrue((await self.start(mode="whisper"))["ok"])
        v = self.esl.vars[leg]
        self.assertEqual((v["eavesdrop_whisper_aleg"], v["eavesdrop_whisper_bleg"], v["zc_monitor_mode"]), ("false", "true", "whisper"))
        self.assertTrue((await self.start(mode="barge"))["ok"])
        self.assertEqual((v["eavesdrop_whisper_aleg"], v["eavesdrop_whisper_bleg"]), ("true", "true"))
        self.assertEqual(self.esl.sent("uuid_transfer"), [f"uuid_transfer {leg} eavesdrop:{AGENT_LEG} inline"] * 3)
        self.assertEqual([m for _, m, _ in self.states()], ["listen", "whisper", "barge"])
        self.assertEqual(len(self.esl.sent("bgapi originate")), 1)

    async def test_refusals(self):
        self.assertEqual((await self.start(mode="record"))["code"], "invalid")
        self.assertEqual((await self.start(monitor_id="x"))["code"], "invalid")
        self.assertEqual((await self.start(supervisor_extension="2001,x=1"))["code"], "invalid")
        self.assertEqual((await self.start(agent_extension="1002"))["code"], "agent_left")
        self.assertEqual((await self.start(supervisor_extension="9999"))["code"], "unknown_extension")
        self.assertEqual((await self.start(supervisor_extension="1001"))["code"], "own_call")
        self.assertEqual((await self.ctl.monitors.start(OTHER, self.req()))["code"], "tenant_mismatch")
        self.channels = [{"name": "sofia/internal/2001@acme.test", "presence_id": "2001@acme.test"}]
        self.assertEqual((await self.start())["code"], "busy")
        self.esl.vars[CALL]["zc_pci_paused"] = "true"
        self.assertEqual((await self.start())["code"], "payment")
        self.esl.vars.pop(CALL)
        self.assertEqual((await self.start())["code"], "call_gone")
        self.assertEqual(self.esl.sent("bgapi originate"), [])
        self.assertEqual(self.ctl.monitors.live, {})

    async def test_all_phones_of_the_supervisor_ring_and_the_one_that_answers_joins(self):
        await self.start()
        self.assertNotIn("origination_uuid", self.esl.sent("bgapi originate")[0])  # user/ would ring the first phone only
        stale, browser, desk = await self.rings(), await self.rings(), await self.rings()
        await self.hung_up(stale, "NORMAL_TEMPORARY_FAILURE")  # a browser that is gone does not end the session
        self.assertEqual(self.states(), [])
        await self.answered(leg=desk)
        await self.hung_up(browser, "LOSE_RACE")
        self.assertEqual(self.states(), [("active", "listen", None)])
        self.assertTrue((await self.start(mode="whisper"))["ok"])
        self.assertEqual(self.esl.sent("uuid_transfer"), [f"uuid_transfer {desk} eavesdrop:{AGENT_LEG} inline"] * 2)
        await self.hung_up(desk)
        self.assertEqual(self.states()[-1], ("ended", "whisper", "hung_up"))

    async def test_two_phones_that_answer_at_once_give_one_session(self):
        await self.start()
        first, second = await self.rings(), await self.rings()
        for leg in (first, second):
            await self.ev("CHANNEL_ANSWER", leg, variable_zc_monitor_id=MID)
        self.assertEqual(self.states(), [])  # FreeSWITCH decides, and its job says which
        await self.job(f"+OK {second}\n")
        await self.hung_up(first, "LOSE_RACE")
        self.assertEqual(self.states(), [("active", "listen", None)])
        self.assertEqual(self.ctl.monitors.live[MID]["leg"], second)

    async def test_leaving_while_it_rings_stops_every_phone(self):
        await self.start()
        first, second = await self.rings(), await self.rings()
        await self.ctl.monitors.stop(TID, {"monitor_id": MID})
        late = await self.rings()  # its channel was made after the stop
        for leg in (first, second, late):
            self.assertIn(f"uuid_kill {leg} ORIGINATOR_CANCEL", self.esl.cmds)
        await self.job(f"+OK {late}\n")  # or it was answered in that moment
        self.assertEqual(len(self.esl.sent(f"uuid_kill {late}")), 2)
        self.assertEqual(self.states(), [("ended", "listen", "stopped")])
        self.assertEqual((self.ctl.monitors.live, self.ctl.monitors.stopping), ({}, {}))

    async def test_an_answer_counts_when_the_result_of_the_job_is_lost(self):
        monitor.JOB_LATE_S, late = 0, monitor.JOB_LATE_S
        self.addCleanup(setattr, monitor, "JOB_LATE_S", late)
        await self.start()
        leg = await self.rings()
        await self.ev("CHANNEL_ANSWER", leg, variable_zc_monitor_id=MID)
        self.assertEqual(self.states(), [("active", "listen", None)])
        self.assertEqual(self.ctl.monitors.live[MID]["leg"], leg)

    async def test_another_company_cannot_touch_a_session(self):
        await self.start()
        self.assertEqual((await self.ctl.monitors.stop(OTHER, {"monitor_id": MID}))["code"], "tenant_mismatch")
        self.assertEqual((await self.ctl.monitors.start(OTHER, self.req(mode="barge")))["code"], "invalid")
        self.assertEqual((await self.ctl.monitors.list(OTHER, {}))["monitors"], [])
        self.assertIn(MID, self.ctl.monitors.live)

    async def test_a_payment_silences_the_supervisor(self):
        await self.start()
        leg = await self.answered()
        await self.start(mode="whisper")
        await self.ctl.pci(TID, {"call_id": CALL}, True)
        self.assertEqual(self.esl.sent(f"uuid_transfer {leg}")[-1], f"uuid_transfer {leg} playback:silence_stream://-1 inline")
        self.assertEqual((await self.start(mode="barge"))["code"], "payment")
        await self.ctl.pci(TID, {"call_id": CALL}, False)
        self.assertEqual(self.esl.sent(f"uuid_transfer {leg}")[-1], f"uuid_transfer {leg} eavesdrop:{AGENT_LEG} inline")
        self.assertEqual([s for s, _, _ in self.states()], ["active", "active", "paused", "active"])

    async def test_a_payment_while_the_supervisors_phone_rings_ends_it(self):
        await self.start()
        await self.ctl.pci(TID, {"call_id": CALL}, True)
        self.assertEqual(self.states(), [("ended", "listen", "payment")])
        self.assertEqual(self.ctl.monitors.live, {})

    async def test_ends(self):
        await self.start()
        leg = await self.answered()
        await self.hung_up(leg)
        self.assertEqual(self.states()[-1], ("ended", "listen", "hung_up"))
        await self.start(monitor_id=MID2)
        leg = await self.answered(MID2)
        self.esl.vars.pop(AGENT_LEG)
        await self.ev("CHANNEL_HANGUP_COMPLETE", AGENT_LEG)
        self.assertEqual(self.states()[-1], ("ended", "listen", "call_ended"))
        self.assertIn(f"uuid_kill {leg} NORMAL_CLEARING", self.esl.cmds)
        await self.hung_up(leg, mid=MID2)
        self.assertEqual(len([s for s in self.states() if s[0] == "ended"]), 2)  # said once per session
        self.assertEqual(await self.ctl.monitors.stop(TID, {"monitor_id": MID}), {"ok": True, "already": True})

    async def test_a_phone_that_cannot_be_reached(self):
        monitor.asyncio.wait = self.wait
        task = asyncio.create_task(self.start())
        while not self.esl.monitor_jobs:
            await asyncio.sleep(0)
        await self.job("-ERR USER_NOT_REGISTERED\n")
        self.assertEqual((await task)["code"], "unregistered")
        await asyncio.sleep(0)
        self.assertEqual(self.states(), [("ended", "listen", "unregistered")])

    async def test_a_supervisor_is_on_one_call_at_a_time(self):
        await self.start()
        await self.answered()
        await self.start(monitor_id=MID2)
        self.assertEqual(self.states()[-1], ("ended", "listen", "replaced"))
        self.assertEqual(list(self.ctl.monitors.live), [MID2])

    async def test_an_opus_agent_leg_gets_an_opus_offer(self):
        self.esl.vars[AGENT_LEG]["read_rate"] = "48000"
        await self.start()
        self.assertIn("absolute_codec_string=^^:OPUS:PCMA:PCMU,", self.esl.sent("bgapi originate")[0])

    async def test_a_restart_finds_the_sessions_and_drops_what_it_cannot_name(self):
        await self.start()
        leg = await self.answered()
        self.esl.vars[leg] = {"zc_tenant_id": TID, "zc_monitor_call": CALL, "zc_monitor_target": AGENT_LEG, "zc_monitor_mode": "whisper",
                              "zc_monitor_sup": "2001", "zc_monitor_agent": "1001", "zc_monitor_notify": "true", "zc_monitor_checked": "true"}
        self.channels = [{"uuid": leg, "presence_data": f"zcmon:{MID}", "callstate": "ACTIVE"},
                         {"uuid": "44444444-2222-4333-8444-555555555555", "presence_data": f"zcmon:{MID2}", "callstate": "ACTIVE"},
                         {"uuid": AGENT_LEG, "presence_data": ""}]
        self.ctl.monitors = monitor.Monitors(self.ctl)
        rep = await self.ctl.monitors.list(TID, {})
        self.assertEqual(rep["monitors"], [{"monitor_id": MID, "call_id": CALL, "state": "active", "mode": "whisper"}])
        self.assertIn("uuid_kill 44444444-2222-4333-8444-555555555555 NORMAL_CLEARING", self.esl.cmds)

    async def test_a_call_the_agent_placed_is_joined_on_the_agents_own_leg(self):
        c = pc.Call(TID, "outbound")
        c.add_ext("1002")
        self.ctl.calls[CALL] = c
        self.ctl.agent_legs.clear()
        await self.start(agent_extension="1002")
        leg = await self.answered()
        self.assertEqual(self.esl.sent("uuid_transfer"), [f"uuid_transfer {leg} eavesdrop:{CALL} inline"])

    # --- what cannot be confirmed ends the session, never the customer's call
    def customer_call_untouched(self):
        self.assertEqual(self.esl.sent(f"uuid_kill {CALL}") + self.esl.sent(f"uuid_kill {AGENT_LEG}"), [])

    def assert_off(self, *legs, reason):
        self.assertEqual(self.ctl.monitors.live, {})
        self.assertEqual([x for x in self.states() if x[0] == "ended"], [("ended", "listen", reason)])
        for leg in legs:
            self.assertTrue(self.esl.sent(f"uuid_kill {leg}"))
        self.customer_call_untouched()

    async def settle(self):
        for _ in range(40):
            await asyncio.sleep(0)

    def no_waiting(self):
        before, monitor.RETRY_S = monitor.RETRY_S, 0
        self.addCleanup(setattr, monitor, "RETRY_S", before)

    async def test_joining_ends_when_a_check_or_the_notice_is_not_confirmed(self):
        for prefix, reply in ((f"uuid_getvar {CALL} zc_pci_paused", TimeoutError), ("uuid_displace", TimeoutError),
                              ("uuid_displace", "-ERR Cannot locate session!"), ("uuid_exists", TimeoutError),
                              ("uuid_setvar", TimeoutError), ("uuid_setvar", "-ERR refused"), ("uuid_transfer", "-ERR refused"),
                              ("uuid_transfer", ConnectionError)):
            with self.subTest(prefix=prefix, reply=reply):
                self.sent_events.clear()
                self.esl.cmds.clear()
                self.broken = []
                self.assertTrue((await self.start())["ok"])
                leg = await self.rings()
                self.broken = [(prefix, reply)]
                await self.answered(leg=leg)
                self.assert_off(leg, reason="failed")
                if prefix != "uuid_transfer":
                    self.assertEqual(self.esl.sent("uuid_transfer"), [])  # so the supervisor never heard anything
                self.assertEqual(self.ctl.monitors.stopping, {})

    async def test_joining_ends_when_nobody_can_be_told(self):
        async def down(*_):
            raise ConnectionError
        await self.start()
        self.ctl.publish_core = down
        leg = await self.answered()
        self.assertEqual(self.ctl.monitors.live, {})
        self.assertTrue(self.esl.sent(f"uuid_kill {leg}"))
        self.customer_call_untouched()

    async def test_a_payment_during_the_checks_wins(self):
        await self.start()
        leg = await self.rings()
        real = self.ctl.getvar

        async def slow(uid, name):
            v = await real(uid, name)
            if name == "zc_pci_paused":  # the pause comes right after the check
                self.ctl.getvar = real
                await self.ctl.pci(TID, {"call_id": CALL}, True)
            return v
        self.ctl.getvar = slow
        await self.answered(leg=leg)
        self.assert_off(leg, reason="payment")
        self.assertEqual(self.esl.sent("uuid_transfer"), [])

    async def two_supervisors(self):
        await self.start()
        first = await self.answered()
        await self.start(monitor_id=MID2, supervisor_extension="2002")
        second = await self.answered(MID2)
        self.sent_events.clear()
        return first, second

    async def test_a_payment_that_cannot_silence_one_supervisor_ends_that_one_and_silences_the_next(self):
        self.esl.vars[CALL]["zen_recording"] = "/rec/x.wav"
        for reply in (TimeoutError, "-ERR refused"):
            with self.subTest(reply=reply):
                first, second = await self.two_supervisors()
                self.broken = [(f"uuid_transfer {first} playback", reply)]
                rep = await self.ctl.pci(TID, {"call_id": CALL}, True)
                self.assertEqual((rep["ok"], rep["recording_masked"]), (True, True))
                self.assertTrue(self.esl.sent(f"uuid_kill {first}"))
                self.assertTrue(self.esl.sent(f"uuid_transfer {second} playback"))
                self.assertEqual(list(self.ctl.monitors.live), [MID2])
                self.assertEqual([x[0] for x in self.states()], ["ended", "paused"])
                self.customer_call_untouched()
                self.broken = []
                await self.ctl.monitors.stop(TID, {"monitor_id": MID2})
                await self.ctl.pci(TID, {"call_id": CALL}, False)

    async def test_a_payment_says_so_while_a_supervisor_may_still_hear(self):
        await self.start()
        leg = await self.answered()
        self.no_waiting()
        self.broken = [(f"uuid_transfer {leg}", TimeoutError), (f"uuid_kill {leg}", TimeoutError)]
        for _ in range(2):  # a repeated pause does not hide it
            rep = await self.ctl.pci(TID, {"call_id": CALL}, True)
            self.assertEqual((rep["ok"], rep.get("code")), (False, "monitored"))
        self.assert_off(leg, reason="payment")
        self.broken = []
        await self.settle()
        self.assertEqual(self.ctl.monitors.stopping, {})
        self.assertTrue((await self.ctl.pci(TID, {"call_id": CALL}, True))["ok"])

    async def test_a_pause_that_fails_itself_still_silences_the_supervisor(self):
        for prefix in (f"uuid_getvar {CALL} zc_tenant_id", f"uuid_setvar {CALL} zc_pci_paused"):
            with self.subTest(prefix=prefix):
                await self.start()
                leg = await self.answered()
                self.broken = [(prefix, TimeoutError)]
                with self.assertRaises(TimeoutError):
                    await self.ctl.pci(TID, {"call_id": CALL}, True)
                self.assertTrue(self.esl.sent(f"uuid_transfer {leg} playback:silence"))
                self.broken = []
                await self.ctl.monitors.stop(TID, {"monitor_id": MID})
                self.esl.vars[CALL].pop("zc_pci_paused", None)

    async def test_a_resume_that_fails_ends_the_session(self):
        await self.start()
        leg = await self.answered()
        await self.ctl.pci(TID, {"call_id": CALL}, True)
        self.broken = [(f"uuid_transfer {leg} eavesdrop", TimeoutError)]
        self.assertTrue((await self.ctl.pci(TID, {"call_id": CALL}, False))["ok"])
        self.assert_off(leg, reason="failed")

    async def test_a_hangup_that_is_not_confirmed_is_repeated_for_every_phone(self):
        await self.start()
        legs = [await self.rings(), await self.rings()]
        self.no_waiting()
        self.broken = [("uuid_kill", TimeoutError)]
        self.assertEqual((await self.ctl.monitors.stop(TID, {"monitor_id": MID}))["code"], "failed")
        self.assert_off(*legs, reason="stopped")
        self.assertEqual(set(self.ctl.monitors.stopping), set(legs))
        self.broken = []
        await self.settle()
        self.assertEqual(self.ctl.monitors.stopping, {})
        self.assertTrue((await self.ctl.monitors.stop(TID, {"monitor_id": MID}))["ok"])

    async def test_a_change_that_is_not_confirmed_ends_the_session(self):
        for prefix in ("uuid_setvar", "uuid_transfer"):
            with self.subTest(prefix=prefix):
                await self.start()
                leg = await self.answered()
                self.broken = [(prefix, TimeoutError)]
                self.assertEqual((await self.start(mode="barge"))["code"], "failed")
                self.assertEqual(self.ctl.monitors.live, {})
                self.assertTrue(self.esl.sent(f"uuid_kill {leg}"))
                self.customer_call_untouched()
                self.broken = []
        await self.start()
        await self.answered()
        self.broken = [("uuid_transfer", "-ERR refused")]  # refused: the old mode goes on
        self.assertEqual((await self.start(mode="barge"))["code"], "failed")
        self.assertEqual(self.ctl.monitors.live[MID]["mode"], "listen")

    async def test_an_originate_without_an_answer_leaves_no_phone_behind(self):
        async def lost(_cmd):
            raise TimeoutError
        self.esl.bgapi = lost
        self.assertEqual((await self.start())["code"], "failed")
        leg = await self.rings()  # FreeSWITCH had carried it out
        self.assert_off(leg, reason="failed")

    # --- a new event socket
    def channel(self, leg, mid=None, up=True):
        return {"uuid": leg, "presence_data": f"zcmon:{mid}" if mid else "", "callstate": "ACTIVE" if up else "RINGING"}

    async def reconnect(self):
        self.ctl.monitors.connected()
        await self.settle()

    async def test_after_a_reconnect_the_sessions_are_compared_with_the_phones(self):
        _, second = await self.two_supervisors()
        orphan = "44444444-2222-4333-8444-555555555555"
        self.channels = [self.channel(CALL), self.channel(AGENT_LEG), self.channel(second, MID2),
                         self.channel(orphan, "55555555-2222-4333-8444-555555555555")]
        await self.reconnect()
        self.assertEqual(self.states(), [("ended", "listen", "hung_up")])  # the first hung up meanwhile
        self.assertEqual(list(self.ctl.monitors.live), [MID2])
        self.assertTrue(self.esl.sent(f"uuid_kill {orphan}"))
        self.assertEqual(self.esl.sent(f"uuid_kill {second}"), [])
        self.esl.vars[CALL]["zc_pci_paused"] = "true"  # a payment began meanwhile
        await self.reconnect()
        self.assertEqual(self.states()[-1], ("paused", "listen", None))
        self.assertTrue(self.esl.sent(f"uuid_transfer {second} playback:silence"))
        self.broken = [(f"uuid_getvar {CALL} zc_pci_paused", TimeoutError)]
        await self.reconnect()
        self.assertEqual(self.states()[-1], ("ended", "listen", "failed"))
        self.assertTrue(self.esl.sent(f"uuid_kill {second}"))
        self.customer_call_untouched()

    async def test_after_a_reconnect_the_agents_leg_is_gone(self):
        await self.start()
        leg = await self.answered()
        self.channels = [self.channel(CALL), self.channel(leg, MID)]
        self.no_waiting()
        self.broken = [("show channels", TimeoutError)]  # asked again until FreeSWITCH says
        await self.reconnect()
        self.assertIn(MID, self.ctl.monitors.live)
        self.broken = []
        await self.settle()
        self.assert_off(leg, reason="call_ended")

    async def test_a_phone_answered_while_the_socket_was_lost_is_checked_first(self):
        await self.start()
        leg = await self.rings()
        self.channels = [self.channel(CALL), self.channel(AGENT_LEG), self.channel(leg, MID)]
        await self.reconnect()
        self.assertEqual(self.states(), [("active", "listen", None)])
        self.assertEqual(len(self.esl.sent("uuid_displace")), 1)

    async def test_a_restart_before_the_checks_were_done_drops_the_phone(self):
        await self.start()
        leg = await self.answered()
        self.esl.vars[leg] = {"zc_tenant_id": TID, "zc_monitor_call": CALL, "zc_monitor_target": AGENT_LEG, "zc_monitor_mode": "listen",
                              "zc_monitor_sup": "2001", "zc_monitor_agent": "1001", "zc_monitor_notify": "true"}
        self.channels = [self.channel(leg, MID)]
        self.ctl.monitors = monitor.Monitors(self.ctl)
        self.broken = [("show channels", TimeoutError)]
        self.assertFalse((await self.ctl.monitors.list(TID, {}))["ok"])  # not known: the console must not close its records
        self.broken = []
        self.assertEqual((await self.ctl.monitors.list(TID, {}))["monitors"], [])
        self.assertTrue(self.esl.sent(f"uuid_kill {leg}"))


if __name__ == "__main__":
    unittest.main()
