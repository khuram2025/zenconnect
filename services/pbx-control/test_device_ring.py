"""Agent-first calls (callbacks, calls from the desk phone, agent-first campaigns) to an extension with several
registered phones: a phone that is gone must not stop the others, one phone gets the call, and exactly that channel is
reported. Fake event socket and fake NATS; no FreeSWITCH, no network.

Run: python -m unittest -v test_device_ring
"""
import asyncio
import unittest
import uuid

from test_queue_followups import CONTACT, Base
from test_queue_parity import TID


GONE, DESK, WEB = (str(uuid.uuid4()) for _ in range(3))
ATTEMPT = "4b1b6b0e-7f43-4c39-8f0e-3f7f0f0b9a11"


class Several(Base):
    phones = 3

    async def asyncSetUp(self):
        await super().asyncSetUp()
        plain = self.esl.api

        async def api(cmd):
            if cmd.startswith("sofia_contact"):
                self.esl.cmds.append(cmd)
                return ",".join(f"sofia/internal/sip:p{i}@192.0.2.{i};transport=ws" for i in range(1, self.phones + 1))
            return await plain(cmd)
        self.esl.api = api
        self.ctl.outbound_trunk = lambda tid, number: None

    def ring(self):
        (x, ring), = self.ctl.rings.items()
        return x, ring

    def command(self):
        cmd, = self.esl.sent("bgapi originate")
        return cmd

    async def phone(self, name, leg, **extra):
        x = self.command().split("zc_ring=")[1].split(",")[0]
        await self.ctl.on_event({
            "Event-Name": name, "Unique-ID": leg, "Channel-Name": "sofia/internal/1001", "Call-Direction": "outbound",
            "variable_zc_ring": x, "variable_zc_tenant_id": TID, "variable_zc_originate": "true",
            "variable_zc_from_extension": "1001", "variable_zc_origin_connector": "dialer",
            "variable_zc_origin_record_id": ATTEMPT, **extra})
        await self.settle()

    async def job(self, result):
        self.esl.jobs[""].set_result(result)
        await self.settle()

    async def done(self):
        await asyncio.sleep(0.45)  # call.answered waits 0.4 s for the bridge
        await self.settle()

    def calls(self, kind):
        return [d["data"]["call_id"] for s, d in self.js.events if s.endswith(".call." + kind)]


class Callback(Several):
    async def start(self):
        rep = await self.ctl.callback(TID, {
            "contact_id": CONTACT, "queue_id": "q1", "attempt": 4, "number": "1099", "ring_timeout_seconds": 30,
            "target": {"type": "extension", "value": "1001"}})
        self.assertEqual(rep, {"ok": True})  # which phone becomes the call is not known yet
        self.assertNotIn("origination_uuid", self.command())
        self.assertIn("process_cdr=false,", self.command())
        # only the phone that wins runs this; execute_on_answer would run on every phone that answers
        self.assertTrue(self.command().endswith("'set:process_cdr=true,transfer:1099 XML acme.test' inline"), self.command())

    async def test_phone_that_is_gone_does_not_stop_the_others(self):
        await self.start()
        await self.phone("CHANNEL_CREATE", GONE)
        await self.phone("CHANNEL_CREATE", DESK)
        await self.phone("CHANNEL_HANGUP_COMPLETE", GONE, **{"Hangup-Cause": "NORMAL_TEMPORARY_FAILURE"})
        await self.phone("CHANNEL_PROGRESS", DESK)
        self.assertEqual(self.js.events, [])  # nothing failed and nothing is reported while phones ring
        await self.phone("CHANNEL_ANSWER", DESK)
        await self.phone("CHANNEL_BRIDGE", DESK, **{"Bridge-A-Unique-ID": DESK, "Bridge-B-Unique-ID": "b-leg"})
        await self.job("+OK " + DESK)
        await self.done()
        self.assertEqual([(r["outcome"], r["call_id"]) for r in self.results()],
                         [("agent_answered", DESK), ("customer_answered", DESK)])
        self.assertEqual((self.calls("started"), self.calls("answered")), ([DESK], [DESK]))
        self.assertIn(f"uuid_setvar {DESK} process_cdr true", self.esl.cmds)
        await self.phone("CHANNEL_HANGUP_COMPLETE", DESK)
        self.assertEqual(self.calls("ended"), [DESK])
        self.assertEqual((self.ctl.rings, self.ctl.callbacks, self.ctl.calls), ({}, {}, {}))

    async def test_two_phones_answer_and_one_wins(self):
        await self.start()
        for leg in (DESK, WEB):
            await self.phone("CHANNEL_CREATE", leg)
            await self.phone("CHANNEL_ANSWER", leg)
        await self.job("+OK " + WEB)
        await self.phone("CHANNEL_HANGUP_COMPLETE", DESK, **{"Hangup-Cause": "LOSE_RACE"})
        await self.done()
        self.assertEqual([r["call_id"] for r in self.results()], [WEB])
        self.assertEqual((self.calls("started"), self.calls("answered"), self.calls("ended")), ([WEB], [WEB], []))
        self.assertEqual(self.ctl.rings, {})
        # The caller is busy: the result belongs to the phone that answered.
        await self.phone("CHANNEL_HANGUP_COMPLETE", WEB, variable_last_bridge_hangup_cause="USER_BUSY")
        self.assertEqual([r["outcome"] for r in self.results()], ["agent_answered", "customer_busy"])
        self.assertEqual(self.calls("ended"), [WEB])

    async def test_nobody_answers_is_one_failed_call(self):
        await self.start()
        for leg in (GONE, DESK, WEB):
            await self.phone("CHANNEL_CREATE", leg)
        await self.phone("CHANNEL_HANGUP_COMPLETE", GONE, **{"Hangup-Cause": "NORMAL_TEMPORARY_FAILURE"})
        await self.phone("CHANNEL_PROGRESS", WEB)
        await self.job("-ERR NO_ANSWER")
        await self.phone("CHANNEL_HANGUP_COMPLETE", WEB, **{"Hangup-Cause": "NO_ANSWER"})
        await self.phone("CHANNEL_HANGUP_COMPLETE", DESK, **{"Hangup-Cause": "NO_ANSWER"})
        self.assertEqual([(r["outcome"], r["cause"]) for r in self.results()], [("agent_no_answer", "no_answer")])
        self.assertEqual((self.calls("started"), self.calls("ended")), ([WEB], [WEB]))  # the one that rang
        self.assertEqual((self.ctl.rings, self.ctl.callbacks), ({}, {}))

    async def test_withdrawn_while_ringing_stops_every_phone(self):
        await self.start()
        await self.phone("CHANNEL_CREATE", DESK)
        self.assertEqual(await self.ctl.cancel_bridge(TID, {"contact_id": CONTACT, "attempt": 4}),
                         {"ok": True, "cancelled": 1})
        await self.phone("CHANNEL_CREATE", WEB)  # its channel came later than the withdrawal
        for leg in (DESK, WEB):
            self.assertIn(f"uuid_kill {leg} ORIGINATOR_CANCEL", self.esl.cmds)
            await self.phone("CHANNEL_HANGUP_COMPLETE", leg, **{"Hangup-Cause": "ORIGINATOR_CANCEL"})
        await self.job("-ERR ORIGINATOR_CANCEL")
        self.assertEqual(self.results(), [])
        self.assertEqual((self.ctl.rings, self.ctl.callbacks), ({}, {}))

    async def test_answer_in_the_moment_it_is_withdrawn(self):
        await self.start()
        await self.phone("CHANNEL_CREATE", DESK)
        await self.phone("CHANNEL_ANSWER", DESK)
        await self.ctl.cancel_bridge(TID, {"contact_id": CONTACT, "attempt": 4})
        await self.job("+OK " + DESK)
        self.assertGreaterEqual(self.esl.cmds.count(f"uuid_kill {DESK} ORIGINATOR_CANCEL"), 1)
        await self.phone("CHANNEL_HANGUP_COMPLETE", DESK, **{"Hangup-Cause": "ORIGINATOR_CANCEL"})
        self.assertEqual(self.results(), [])
        self.assertEqual((self.ctl.rings, self.ctl.callbacks), ({}, {}))

    async def test_withdrawn_after_the_answer_ends_that_phone(self):
        await self.start()
        await self.phone("CHANNEL_CREATE", DESK)
        await self.phone("CHANNEL_ANSWER", DESK)
        await self.job("+OK " + DESK)
        await self.ctl.cancel_bridge(TID, {"contact_id": CONTACT, "attempt": 4, "call_id": DESK})
        self.assertIn(f"uuid_kill {DESK} ORIGINATOR_CANCEL", self.esl.cmds)

    async def test_retried_command_rings_once(self):
        await self.start()
        again = {"contact_id": CONTACT, "attempt": 4, "number": "1099", "target": {"type": "extension", "value": "1001"}}
        self.assertEqual(await self.ctl.callback(TID, again), {"ok": True})
        await self.phone("CHANNEL_ANSWER", DESK)
        await self.job("+OK " + DESK)
        self.assertEqual(await self.ctl.callback(TID, again), {"ok": True, "call_id": DESK})
        self.command()  # still one originate

    async def test_withdrawn_before_any_phone_rang(self):
        looked, go = asyncio.Event(), asyncio.Event()
        plain = self.esl.api

        async def api(cmd):
            if cmd.startswith("sofia_contact"):
                looked.set()
                await go.wait()
            return await plain(cmd)
        self.esl.api = api
        task = asyncio.create_task(self.ctl.callback(TID, {
            "contact_id": CONTACT, "attempt": 4, "number": "1099", "target": {"type": "extension", "value": "1001"}}))
        await looked.wait()
        await self.ctl.cancel_bridge(TID, {"contact_id": CONTACT, "attempt": 4})
        go.set()
        self.assertEqual((await task)["code"], "call_gone")
        self.assertEqual((self.esl.sent("bgapi originate"), self.ctl.callbacks), ([], {}))


class Originate(Several):
    async def start(self):
        task = asyncio.create_task(self.ctl.originate(TID, {
            "from_extension": "1001", "to_number": "1099", "origin": {"connector": "dialer", "record_id": ATTEMPT}}))
        await self.settle()
        return task

    async def test_campaign_call_is_the_phone_that_answered(self):
        task = await self.start()
        await self.phone("CHANNEL_CREATE", GONE)
        await self.phone("CHANNEL_HANGUP_COMPLETE", GONE, **{"Hangup-Cause": "NORMAL_TEMPORARY_FAILURE"})
        self.assertFalse(task.done())  # a dead phone alone is no answer to the command
        await self.phone("CHANNEL_CREATE", WEB)
        await self.phone("CHANNEL_PROGRESS", WEB)
        self.assertEqual(await task, {"ok": True})
        await self.phone("CHANNEL_ANSWER", WEB)
        await self.job("+OK " + WEB)
        await self.done()
        await self.phone("CHANNEL_HANGUP_COMPLETE", WEB)
        # The campaign engine finds its attempt by origin.record_id, then follows this call id.
        for kind in ("started", "answered", "ended"):
            data, = [d["data"] for s, d in self.js.events if s.endswith(".call." + kind)]
            self.assertEqual((data["call_id"], data["origin"]), (WEB, {"connector": "dialer", "record_id": ATTEMPT}))
        self.assertEqual((self.ctl.rings, self.ctl.orig_wait, self.ctl.calls), ({}, {}, {}))

    async def test_all_phones_fail(self):
        task = await self.start()
        for leg in (GONE, WEB):
            await self.phone("CHANNEL_CREATE", leg)
            await self.phone("CHANNEL_HANGUP_COMPLETE", leg, **{"Hangup-Cause": "USER_BUSY"})
        await self.job("-ERR USER_BUSY")
        self.assertEqual((await task)["code"], "busy")
        self.assertEqual(len(self.calls("ended")), 1)
        self.assertEqual((self.ctl.rings, self.ctl.orig_wait), ({}, {}))

    async def test_event_socket_lost_after_the_answer(self):
        task = await self.start()
        await self.phone("CHANNEL_CREATE", DESK)
        await self.phone("CHANNEL_ANSWER", DESK)
        self.assertEqual(await task, {"ok": True})
        self.esl.jobs[""].set_exception(ConnectionError())
        await self.settle()
        await self.done()
        self.assertEqual((self.calls("started"), self.calls("answered")), ([DESK], [DESK]))
        self.assertEqual(self.ctl.rings, {})

    async def test_other_company_and_foreign_channels_are_left_alone(self):
        await self.start()
        _, ring = self.ring()
        await self.phone("CHANNEL_CREATE", DESK, variable_zc_tenant_id="7f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f")
        await self.phone("CHANNEL_CREATE", "not-a-channel")
        self.assertEqual(ring["legs"], {})
        await self.job("-ERR USER_NOT_REGISTERED")


class One(Originate):
    """One registered phone: unchanged, the id in the reply is the call."""
    phones = 1

    async def test_campaign_call_is_the_phone_that_answered(self):
        task = await self.start()
        self.assertEqual(self.ctl.rings, {})
        x = self.command().split("origination_uuid=")[1].split(",")[0]
        self.assertNotIn("process_cdr", self.command())
        await self.ctl.on_event({"Event-Name": "CHANNEL_PROGRESS", "Unique-ID": x, "variable_zc_tenant_id": TID})
        self.assertEqual(await task, {"ok": True, "call_id": x})

    test_all_phones_fail = test_event_socket_lost_after_the_answer = None
    test_other_company_and_foreign_channels_are_left_alone = None


if __name__ == "__main__":
    unittest.main()
