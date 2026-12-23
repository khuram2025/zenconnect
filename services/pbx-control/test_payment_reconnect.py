"""A payment pause that was not confirmed, and supervisors who are already on the call or try to join it.

Run in services/pbx-control: python -m unittest -v test_payment_reconnect
"""
import asyncio
import unittest

import monitor
import test_monitor
from test_monitor import AGENT_LEG, CALL, MID, MID2, TID


class PaymentReconnect(test_monitor.Monitoring):
    for _name in dir(test_monitor.Monitoring):  # only its helpers; its own tests run in test_monitor
        if _name.startswith("test_"):
            locals()[_name] = None

    def attached(self, leg):
        return len(self.esl.sent(f"uuid_transfer {leg} eavesdrop"))

    def everything_is_there(self, *legs):
        self.channels = [self.channel(CALL), self.channel(AGENT_LEG)] + [self.channel(leg, mid) for leg, mid in legs]

    async def pause_without_marker(self):
        self.broken = [(f"uuid_setvar {CALL} zc_pci_paused", TimeoutError)]
        rep = await self.ctl.pci(TID, {"call_id": CALL}, True)
        self.broken = []
        self.assertFalse(rep["ok"])

    async def resume_held_up(self, status=200):
        """A resume that has cleared the marker and waits for a stream."""
        gate = asyncio.Event()
        self.ctl.streams["s1"] = {"call_id": CALL, "tid": TID, "mode": "listen", "leg": "x", "ai": None}

        async def gw(_method, path, _body=None):
            if path.endswith("/resume"):
                await gate.wait()
                return status, {}
            return 200, {}
        self.ctl.gw = gw
        await self.ctl.pci(TID, {"call_id": CALL}, True)
        task = asyncio.create_task(self.ctl.pci(TID, {"call_id": CALL}, False))
        await self.settle()
        self.assertEqual(self.esl.vars[CALL]["zc_pci_paused"], "false")
        return gate, task

    async def test_a_reconnect_after_an_unconfirmed_pause_keeps_the_supervisor_silent(self):
        await self.start()
        leg = await self.answered()
        await self.pause_without_marker()
        before = self.attached(leg)
        self.everything_is_there((leg, MID))
        await self.reconnect()
        self.assertEqual(self.attached(leg), before)
        self.assertTrue((await self.ctl.pci(TID, {"call_id": CALL}, False))["ok"])  # a confirmed resume ends it
        self.assertEqual(self.attached(leg), before + 1)

    async def test_nobody_joins_after_an_unconfirmed_pause(self):
        await self.pause_without_marker()
        self.assertEqual((await self.start()).get("code"), "payment")
        self.assertTrue((await self.ctl.pci(TID, {"call_id": CALL}, False))["ok"])
        self.assertTrue((await self.start())["ok"])

    async def test_a_pause_whose_call_check_fails_outlasts_a_running_resume(self):
        await self.start()
        leg = await self.answered()
        gate, resume = await self.resume_held_up()

        async def pause():
            try:
                await self.ctl.pci(TID, {"call_id": CALL}, True)
            except TimeoutError:
                pass
        self.broken = [(f"uuid_getvar {CALL} zc_tenant_id", TimeoutError)]
        paused = asyncio.create_task(pause())
        await self.settle()
        self.broken = []
        gate.set()
        await asyncio.wait_for(asyncio.gather(resume, paused), 2)
        self.assertTrue(self.ctl.monitors.live[MID]["silent"])
        self.assertIn("playback:silence", self.esl.sent(f"uuid_transfer {leg}")[-1])

    async def test_a_pause_whose_call_check_fails_silences_a_supervisor_from_before_a_restart(self):
        await self.start()
        leg = await self.answered()
        self.esl.vars[leg].update({"zc_tenant_id": TID, "zc_monitor_call": CALL, "zc_monitor_target": AGENT_LEG, "zc_monitor_mode": "listen",
                                   "zc_monitor_sup": "2001", "zc_monitor_agent": "1001", "zc_monitor_notify": "true",
                                   "zc_monitor_checked": "true"})
        self.everything_is_there((leg, MID))
        self.ctl.monitors = monitor.Monitors(self.ctl)
        self.broken = [(f"uuid_getvar {CALL} zc_tenant_id", TimeoutError)]
        with self.assertRaises(TimeoutError):
            await self.ctl.pci(TID, {"call_id": CALL}, True)
        self.broken = []
        self.assertIn("playback:silence", self.esl.sent(f"uuid_transfer {leg}")[-1])
        before = self.attached(leg)
        await self.reconnect()
        self.assertEqual(self.attached(leg), before)

    async def test_nobody_gets_in_while_a_resume_is_not_confirmed(self):
        await self.start()
        leg = await self.answered()
        gate, resume = await self.resume_held_up(status=500)
        before = self.attached(leg)
        self.everything_is_there((leg, MID))
        self.ctl.monitors.connected()
        await self.settle()
        self.assertEqual((await self.start(monitor_id=MID2, supervisor_extension="2002"))["code"], "payment")
        self.assertEqual((await self.start(mode="barge"))["code"], "payment")
        gate.set()
        self.assertEqual((await asyncio.wait_for(resume, 2))["code"], "still_paused")
        await self.settle()
        self.assertEqual(self.attached(leg), before)

    async def test_a_pause_that_waits_for_another_change_silences_the_supervisor_first(self):
        await self.start()
        leg = await self.answered()
        async with self.ctl.payment_lock(CALL):
            pause = asyncio.create_task(self.ctl.pci(TID, {"call_id": CALL}, True))
            await self.settle()
            self.assertIn("playback:silence", self.esl.sent(f"uuid_transfer {leg}")[-1])
            self.assertFalse(pause.done())
        self.assertTrue((await pause)["ok"])
        self.assertTrue(self.ctl.monitors.live[MID]["silent"])

    async def test_a_payment_on_one_call_does_not_hold_up_the_end_of_a_session_on_another(self):
        await self.start()
        leg = await self.answered()
        self.channels = [self.channel(CALL), self.channel(AGENT_LEG), self.channel(leg, MID)]
        gone = {**self.ctl.monitors.live[MID], "call_id": "cccccccc-0000-4000-8000-000000000001", "target": "cccccccc-0000-4000-8000-000000000002",
                "legs": set(), "leg": "cccccccc-0000-4000-8000-000000000003", "done": asyncio.get_running_loop().create_future()}
        self.ctl.monitors.live[MID2] = gone
        async with self.ctl.payment_lock(CALL):
            await self.reconnect()
            self.assertEqual(gone["state"], "ended")
        await self.settle()
        self.assertEqual(self.ctl.monitors.live[MID]["state"], "active")

    async def test_nothing_is_kept_for_a_call_that_ended_meanwhile(self):
        self.broken = [(f"uuid_setvar {CALL}", "-ERR No such channel!"), (f"uuid_exists {CALL}", "false")]
        for on in (True, False):
            self.assertFalse((await self.ctl.pci(TID, {"call_id": CALL}, on))["ok"])
            self.assertEqual(self.ctl.resuming, set())

    async def test_pauses_resumes_and_reconnects_do_not_wait_for_each_other_for_ever(self):
        await self.start()
        leg = await self.answered()
        self.everything_is_there((leg, MID))
        self.no_waiting()

        async def quiet(step):
            try:
                await step
            except TimeoutError:
                pass
        for prefix in ("nothing", "show channels", "uuid_transfer", f"uuid_getvar {CALL}"):
            with self.subTest(prefix=prefix):
                self.ctl.monitors.adopted = False
                self.broken = [(prefix, TimeoutError)]
                steps = [asyncio.create_task(quiet(self.ctl.pci(TID, {"call_id": CALL}, i % 2 == 0))) for i in range(6)]
                for _ in range(3):
                    self.ctl.monitors.connected()
                await asyncio.wait_for(asyncio.gather(*steps), 3)
                self.broken = []
                await asyncio.sleep(0.02)
                self.assertFalse(self.ctl.payment_lock(CALL).locked() or self.ctl.monitors.adopting.locked())


if __name__ == "__main__":
    unittest.main()
