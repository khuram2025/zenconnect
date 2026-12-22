"""Alerts to the web phone app for calls pbx-control places itself (phonealerts.py): queue offers, ring_all rounds,
callbacks and agent-first calls. Fake event socket and NATS, synthetic calls only.

Run: python -m unittest -v test_phone_alerts
"""
import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import phonealerts
import pbx_control as pc
from test_queue_parity import CALL, TID, Base as QueueBase

APP = "11111111-2222-4333-8444-555555555555"
DESK = "77777777-2222-4333-8444-555555555555"  # a second phone registered on the extension


class Base(QueueBase):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.file = Path(tempfile.mkdtemp(prefix="zc-lines-")) / "phone-lines.json"
        self.file.write_text(json.dumps({TID: ["1001", "1002"]}))
        p = mock.patch.object(phonealerts, "LINES_FILE", self.file)
        p.start()
        self.addCleanup(p.stop)
        self.core = []

        async def publish_core(tid, domain, kind, data, subject):
            self.core.append(data)
        self.ctl.publish_core = publish_core
        self.ctl.outbound_trunk = lambda tid, n: ("t1", {}, n)
        api = self.esl.api

        async def known(cmd):  # the extensions exist
            return "true" if cmd.startswith("user_exists") else await api(cmd)
        self.esl.api = known

    def offers(self, ringing=True):
        return [d for d in self.core if d["ringing"] is ringing]

    async def resume(self, attempt, ext="1001", leg=APP, tid=TID):
        base = {"Channel-Name": f"sofia/internal/{ext}@acme.test", "Call-Direction": "inbound",
                "Caller-Destination-Number": f"*981*{attempt}", "variable_zc_tenant_id": tid,
                "variable_zc_caller_ext": ext, "variable_zc_dir": "internal", "variable_sip_from_user": ext,
                "variable_zc_resume_id": attempt}
        await self.ev("CHANNEL_CREATE", leg, **base)
        await self.ev("CHANNEL_EXECUTE", leg, Application="pickup", variable_zen_route="phone_resume", **base)
        await self.ev("CUSTOM", leg, **{"Event-Subclass": "zc::phone", **base})
        for _ in range(20):
            await asyncio.sleep(0)
        return base

    async def gone(self, leg, cause="SUBSCRIBER_ABSENT"):
        """The agent's only device failed, and with it the originate job (FakeEsl, Base.ev)."""
        await self.ev("CHANNEL_HANGUP_COMPLETE", leg, **{"Hangup-Cause": cause})

    def nothing_left(self):
        self.assertEqual((self.ctl.agent_legs, self.ctl.agent_offers, self.ctl.alerts.offers), ({}, {}, {}))
        self.assertEqual(len(self.offers(True)), len(self.offers(False)))

    async def second_device(self, leg, uid):
        """Another phone registered on the same extension starts to ring."""
        await self.ev("CHANNEL_CREATE", uid, variable_zc_agent_offer=self.ctl.agent_legs[leg]["offer"],
                      variable_zc_tenant_id=TID)
        await self.ev("CHANNEL_PROGRESS", uid)
        return uid

    async def offer(self, ext="1001", **extra):
        """A queue offer to one agent; returns (reply, uuid of its first device's channel)."""
        t = asyncio.create_task(self.ctl.bridge(TID, {
            "call_id": CALL, "contact_id": "k1", "queue_id": "q1", "attempt": 1, "ring_timeout_seconds": 30,
            "target": {"type": "extension", "value": ext}, **extra}))
        for _ in range(20):
            await asyncio.sleep(0)
        return t, next(iter(self.ctl.agent_legs))


class QueueOffer(Base):
    async def test_registered_phone_and_app_ring_and_the_phone_wins(self):
        t, leg = await self.offer()
        o, = self.offers()
        self.assertEqual({k: o[k] for k in ("extension", "seconds", "source")},
                         {"extension": "1001", "seconds": 30, "source": "queue"})
        self.assertEqual(sorted(o), ["attempt", "extension", "ringing", "seconds", "source"])  # nothing about the caller
        await self.ev("CHANNEL_PROGRESS", leg)
        self.assertEqual(await t, {"ok": True})
        await self.ev("CHANNEL_ANSWER", leg)
        self.assertEqual([x["attempt"] for x in self.offers(False)], [o["attempt"]])
        self.assertEqual(self.esl.sent("uuid_bridge"), [f"uuid_bridge {CALL} {leg}"])
        await self.resume(o["attempt"])  # too late
        self.assertIn(f"uuid_kill {APP} CALL_REJECTED", self.esl.cmds)
        self.assertEqual(self.events("started"), [])

    async def test_locked_phone_answers_after_the_registered_leg_failed(self):
        t, leg = await self.offer()
        await self.gone(leg)
        self.assertEqual(await t, {"ok": True})  # nobody registered, but the app is being alerted
        self.assertEqual(self.events("bridge_failed"), [])
        await self.resume(self.offers()[0]["attempt"])
        self.assertIn(f"uuid_answer {APP}", self.esl.cmds)
        self.assertEqual(self.esl.sent("uuid_kill"), [])
        await self.ev("CHANNEL_ANSWER", APP)
        self.assertEqual(self.esl.sent("uuid_bridge"), [f"uuid_bridge {CALL} {APP}"])
        b, = self.events("bridged")
        self.assertEqual((b["extension"], b["agent_leg_id"], b["contact_id"]), ("1001", APP, "k1"))
        self.assertEqual(len(self.offers(False)), 1)
        self.assertEqual(self.events("started"), [])  # the app's own leg is not a call of its own
        await self.ev("CHANNEL_HANGUP_COMPLETE", APP, **{"Hangup-Cause": "NORMAL_CLEARING"})
        self.nothing_left()
        self.assertEqual(self.events("bridge_failed"), [])

    async def test_app_answers_while_another_phone_rings(self):
        t, leg = await self.offer()
        await self.ev("CHANNEL_PROGRESS", leg)
        await t
        await self.resume(self.offers()[0]["attempt"])
        self.assertIn(f"uuid_kill {leg} LOSE_RACE", self.esl.cmds)
        await self.ev("CHANNEL_HANGUP_COMPLETE", leg, **{"Hangup-Cause": "LOSE_RACE"})
        await self.ev("CHANNEL_ANSWER", APP)
        self.assertEqual(len(self.events("bridged")), 1)
        self.assertEqual(self.events("bridge_failed"), [])

    async def test_nobody_answers(self):
        with mock.patch.object(self.ctl.alerts, "live", return_value=30):
            t, leg = await self.offer()
            await self.gone(leg, "USER_NOT_REGISTERED")
            await t
        attempt = self.offers()[0]["attempt"]
        self.ctl.alerts.offers[attempt]["task"].cancel()
        await self.ctl.alerts._expire(attempt, 0)
        f, = self.events("bridge_failed")
        self.assertEqual(f["cause"], "no_answer")
        self.nothing_left()

    async def test_declined_on_the_phone_ends_the_offer(self):
        t, leg = await self.offer()
        await self.ev("CHANNEL_PROGRESS", leg)
        await t
        await self.ev("CHANNEL_HANGUP_COMPLETE", leg, **{"Hangup-Cause": "CALL_REJECTED"})
        self.assertEqual([x["cause"] for x in self.events("bridge_failed")], ["rejected"])
        self.assertEqual(len(self.offers(False)), 1)

    async def test_caller_gives_up_while_only_the_app_is_alerted(self):
        t, leg = await self.offer()
        await self.gone(leg)
        await t
        self.assertEqual(await self.ctl.cancel_agent_legs(CALL), 1)
        self.nothing_left()
        await self.resume(self.offers()[0]["attempt"])
        self.assertIn(f"uuid_kill {APP} CALL_REJECTED", self.esl.cmds)

    async def test_app_hangs_up_before_it_is_connected(self):
        t, leg = await self.offer()
        await self.gone(leg)
        await t
        await self.resume(self.offers()[0]["attempt"])
        await self.ev("CHANNEL_HANGUP_COMPLETE", APP, **{"Hangup-Cause": "ORIGINATOR_CANCEL"})
        self.assertEqual([x["cause"] for x in self.events("bridge_failed")], ["no_answer"])  # never "call_gone"

    async def test_only_that_extension_of_that_company_may_take_it(self):
        t, leg = await self.offer()
        await self.ev("CHANNEL_PROGRESS", leg)
        await t
        attempt = self.offers()[0]["attempt"]
        for ext, tid in (("1002", TID), ("1001", "9f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f")):
            self.esl.cmds.clear()
            await self.resume(attempt, ext=ext, tid=tid)
            self.assertEqual(self.esl.sent("uuid_"), [f"uuid_kill {APP} CALL_REJECTED"])
        self.assertIn(attempt, self.ctl.alerts.offers)

    async def test_without_an_app_nothing_changes(self):
        t, leg = await self.offer("1003")
        self.assertEqual(self.core, [])
        await self.gone(leg)
        self.assertEqual((await t)["code"], "unregistered")

    async def test_campaign_call(self):
        call = pc.Call(TID, "outbound", {"connector": "dialer", "record_id": "r1"})
        self.ctl.calls[CALL] = call
        t, leg = await self.offer()
        self.assertEqual(self.offers()[0]["source"], "campaign")
        await self.ev("CHANNEL_PROGRESS", leg)
        await t

    async def test_dead_device_then_a_live_one_answers(self):
        t, dead = await self.offer()
        live = await self.second_device(dead, DESK)
        await self.ctl.on_event({"Event-Name": "CHANNEL_HANGUP_COMPLETE", "Unique-ID": dead, "Hangup-Cause": "NO_ROUTE_DESTINATION"})
        await asyncio.sleep(0.01)
        self.assertEqual((await t, self.events("bridge_failed"), len(self.offers(False))), ({"ok": True}, [], 0))
        self.esl.jobs[dead].set_result("+OK " + live)
        await asyncio.sleep(0.01)
        self.assertEqual(self.esl.sent("uuid_bridge"), [f"uuid_bridge {CALL} {live}"])
        await self.resume(self.offers()[0]["attempt"])  # the app is too late
        self.assertIn(f"uuid_kill {APP} CALL_REJECTED", self.esl.cmds)
        await self.ev("CHANNEL_HANGUP_COMPLETE", live, **{"Hangup-Cause": "NORMAL_CLEARING"})
        self.nothing_left()

    async def test_app_answers_while_two_devices_ring(self):
        t, one = await self.offer()
        two = await self.second_device(one, DESK)
        await t
        await self.resume(self.offers()[0]["attempt"])
        self.assertEqual(self.esl.sent("uuid_kill"), [f"uuid_kill {one} LOSE_RACE", f"uuid_kill {two} LOSE_RACE"])
        late = await self.late_device(one)  # its channel was still being created
        self.assertIn(f"uuid_kill {late} LOSE_RACE", self.esl.cmds)
        for u in (two, late, one):  # the last one ends the job with an error
            await self.gone(u, "LOSE_RACE")
        self.assertEqual(self.events("bridge_failed"), [])
        await self.ev("CHANNEL_ANSWER", APP)
        self.assertEqual(self.esl.sent("uuid_bridge"), [f"uuid_bridge {CALL} {APP}"])
        self.assertEqual(len(self.events("bridged")), 1)
        await self.gone(APP, "NORMAL_CLEARING")
        self.nothing_left()

    async def late_device(self, leg):
        late = DESK.replace("7777", "8888")
        await self.ev("CHANNEL_CREATE", late, variable_zc_agent_offer=self.ctl.agent_legs[leg]["offer"], variable_zc_tenant_id=TID)
        return late

    async def test_device_and_app_answer_together(self):
        t, leg = await self.offer()
        await self.ev("CHANNEL_PROGRESS", leg)
        await t
        await self.resume(self.offers()[0]["attempt"])
        self.esl.jobs[leg].set_result("+OK " + leg)  # FreeSWITCH had already chosen the device
        await asyncio.sleep(0.01)
        await self.ev("CHANNEL_ANSWER", APP)
        self.assertEqual(self.esl.sent("uuid_bridge"), [f"uuid_bridge {CALL} {APP}"])
        self.assertEqual(self.esl.sent(f"uuid_kill {leg}")[-1], f"uuid_kill {leg} LOSE_RACE")
        self.assertEqual(self.events("bridge_failed"), [])

    async def test_all_devices_fail_while_the_app_rings_and_the_caller_leaves(self):
        t, one = await self.offer()
        two = await self.second_device(one, DESK)
        await t
        for u in (two, one):
            await self.gone(u, "NO_ANSWER")
        leg, = self.ctl.agent_offers.values()
        self.assertEqual((leg["app_only"], self.ctl.agent_legs, self.events("bridge_failed")), (True, {}, []))
        await self.ev("CHANNEL_HANGUP_COMPLETE", CALL, **{"Hangup-Cause": "ORIGINATOR_CANCEL"})
        self.nothing_left()
        await self.resume(self.offers()[0]["attempt"])
        self.assertIn(f"uuid_kill {APP} CALL_REJECTED", self.esl.cmds)
        self.assertEqual((self.esl.sent("uuid_bridge"), self.events("bridge_failed")), ([], []))

    async def test_caller_leaves_before_the_phones_ring(self):
        async def publish_core(tid, domain, kind, data, subject):
            self.core.append(data)
            if data["ringing"]:
                await self.ctl.cancel_agent_legs(CALL)
        self.ctl.publish_core = publish_core
        rep = await self.ctl.bridge(TID, {"call_id": CALL, "contact_id": "k1", "queue_id": "q1", "attempt": 1,
                                          "target": {"type": "extension", "value": "1001"}})
        self.assertFalse(rep["ok"])
        self.assertEqual((self.esl.sent("bgapi"), self.events("bridge_failed")), ([], []))
        self.nothing_left()


class RingAll(Base):
    async def test_the_app_wins_the_round(self):
        rep = await self.ctl.bridge(TID, {
            "call_id": CALL, "contact_id": "k1", "queue_id": "q1", "attempt": 4, "ring_timeout_seconds": 30,
            "targets": [{"type": "extension", "value": v, "attempt": i} for i, v in enumerate(("1001", "1002", "1003"), 4)]})
        self.assertEqual(rep["legs"], 3)
        self.assertEqual([o["extension"] for o in self.offers()], ["1001", "1002"])
        legs = {leg["extension"]: x for x, leg in self.ctl.agent_legs.items()}
        await self.gone(legs["1001"])
        await self.gone(legs["1002"])
        for _ in range(10):
            await asyncio.sleep(0)
        self.assertEqual(self.events("bridge_failed"), [])
        await self.resume(self.offers()[1]["attempt"], ext="1002")
        await self.ev("CHANNEL_ANSWER", APP)
        self.assertEqual(self.events("bridged")[0]["extension"], "1002")
        self.assertIn(f"uuid_kill {legs['1003']} LOSE_RACE", self.esl.cmds)
        self.assertEqual(len(self.offers(False)), 2)
        await self.gone(legs["1003"], "LOSE_RACE")
        await self.gone(APP, "NORMAL_CLEARING")
        self.assertEqual(self.events("bridge_failed"), [])
        self.nothing_left()

    async def test_two_apps_answer_at_the_same_moment(self):
        await self.ctl.bridge(TID, {
            "call_id": CALL, "contact_id": "k1", "queue_id": "q1", "attempt": 4, "ring_timeout_seconds": 30,
            "targets": [{"type": "extension", "value": v, "attempt": i} for i, v in enumerate(("1001", "1002"), 4)]})
        first, second = list(self.ctl.agent_legs)
        for x in (first, second):
            await self.gone(x)
        await asyncio.sleep(0.01)
        api, other = self.esl.api, APP.replace("1111", "9999")

        async def slow(cmd):  # the winner answers while the second app is being taken over
            if cmd.startswith(f"uuid_setvar_multi {other}"):
                await self.ev("CHANNEL_ANSWER", APP)
            return await api(cmd)
        await self.resume(self.offers()[0]["attempt"], leg=APP)
        self.esl.api = slow
        await self.resume(self.offers()[1]["attempt"], ext="1002", leg=other)
        self.assertIn(f"uuid_kill {other} LOSE_RACE", self.esl.cmds)
        self.assertEqual(self.esl.sent("uuid_bridge"), [f"uuid_bridge {CALL} {APP}"])


class AgentFirst(Base):
    CONTACT = "aaaaaaaa-1111-4222-8333-444444444444"

    def results(self):
        return [(d["data"]["call_id"], d["data"]["outcome"]) for s, d in self.js.events
                if s.endswith(".call.callback_result")]

    async def callback(self):
        rep = await self.ctl.callback(TID, {"contact_id": self.CONTACT, "attempt": 1, "number": "+15550100",
                                            "target": {"type": "extension", "value": "1001"}})
        self.assertTrue(rep["ok"])
        return rep["call_id"]

    async def test_callback_answered_in_the_app(self):
        x = await self.callback()
        self.assertEqual(self.offers()[0]["source"], "callback")
        self.esl.jobs[x].set_result("-ERR SUBSCRIBER_ABSENT")
        await asyncio.sleep(0.01)
        self.assertEqual(self.results(), [])
        await self.resume(self.offers()[0]["attempt"])
        self.assertEqual(self.results(), [(APP, "agent_answered")])
        self.assertIn(f"uuid_transfer {APP} +15550100 XML acme.test", self.esl.cmds)
        self.assertTrue(any(f"zc_callback_contact={self.CONTACT}" in c for c in self.esl.sent(f"uuid_setvar_multi {APP}")))
        await self.ev("CHANNEL_BRIDGE", APP, **{"Bridge-A-Unique-ID": APP, "Bridge-B-Unique-ID": "z"})
        self.assertEqual(self.results()[-1], (APP, "customer_answered"))

    async def test_callback_nobody_answers_and_withdrawn(self):
        x = await self.callback()
        self.esl.jobs[x].set_result("-ERR SUBSCRIBER_ABSENT")
        await asyncio.sleep(0.01)
        await self.ctl.alerts._expire(self.offers()[0]["attempt"], 0)
        self.assertEqual(self.results(), [(x, "agent_no_answer")])
        self.assertEqual(self.ctl.callbacks, {})
        self.js.events.clear()
        x = await self.callback()
        self.esl.jobs[x].set_result("-ERR SUBSCRIBER_ABSENT")
        await asyncio.sleep(0.01)
        self.assertEqual((await self.ctl.cancel_callback(TID, {"contact_id": self.CONTACT, "attempt": 1}))["cancelled"], 1)
        self.assertEqual((self.results(), self.ctl.callbacks, self.ctl.app_first), ([], {}, {}))

    async def originate(self):
        t = asyncio.create_task(self.ctl.originate(TID, {
            "from_extension": "1001", "to_number": "+15550100", "origin": {"connector": "dialer", "record_id": "a1"}}))
        for _ in range(20):
            await asyncio.sleep(0)
        return t, next(iter(self.esl.jobs))

    async def test_preview_call_answered_in_the_app_is_one_call(self):
        t, x = await self.originate()
        self.assertEqual(self.offers()[0]["source"], "campaign")
        base = {"Channel-Name": "sofia/internal/x@h", "Call-Direction": "outbound", "variable_zc_tenant_id": TID,
                "variable_zc_originate": "true", "variable_zc_from_extension": "1001",
                "variable_zc_origin_connector": "dialer", "variable_zc_origin_record_id": "a1"}
        await self.ev("CHANNEL_CREATE", x, **base)
        await self.ev("CHANNEL_PROGRESS", x, **base)
        self.assertEqual((await t)["call_id"], x)
        leg = await self.resume(self.offers()[0]["attempt"])
        await self.ev("CHANNEL_HANGUP_COMPLETE", x, **{**base, "Hangup-Cause": "LOSE_RACE"})
        self.assertEqual((self.events("started"), self.events("ended")), ([], []))
        with mock.patch.object(pc.asyncio, "sleep", mock.AsyncMock()):
            await self.ctl.on_a_leg({**leg, "Event-Name": "CHANNEL_ANSWER", "Unique-ID": APP}, "CHANNEL_ANSWER", APP,
                                    self.ctl.calls[APP])
        s, = self.events("started")
        self.assertEqual((s["call_id"], s["origin"]["record_id"], s["destination_number"], s["extensions"], s["direction"]),
                         (APP, "a1", "+15550100", ["1001"], "outbound"))
        self.assertEqual(len(self.events("answered")), 1)

    async def test_preview_call_nobody_answers(self):
        t, x = await self.originate()
        self.esl.jobs[x].set_result("-ERR SUBSCRIBER_ABSENT")
        self.assertTrue((await t)["ok"])
        await self.ctl.alerts._expire(self.offers()[0]["attempt"], 0)
        e, = self.events("ended")
        self.assertEqual((e["call_id"], e["hangup_cause"], e["origin"]["record_id"]), (x, "NO_ANSWER", "a1"))

    async def test_desk_phone_answers_first(self):
        t, x = await self.originate()
        base = {"Channel-Name": "sofia/internal/x@h", "Call-Direction": "outbound", "variable_zc_tenant_id": TID,
                "variable_zc_originate": "true", "variable_zc_from_extension": "1001"}
        await self.ev("CHANNEL_CREATE", x, **base)
        await self.ev("CHANNEL_ANSWER", x, **base)
        self.assertEqual((await t)["call_id"], x)
        self.assertEqual([s["call_id"] for s in self.events("started")], [x])
        self.assertEqual(len(self.offers(False)), 1)
        await self.resume(self.offers()[0]["attempt"])
        self.assertIn(f"uuid_kill {APP} CALL_REJECTED", self.esl.cmds)


class DialPlanGroups(Base):
    async def test_every_member_rung_by_the_bridge_is_alerted(self):
        a = "3cede4fb-1345-4083-b596-f8f9ce8b3599"
        e = {"variable_zc_tenant_id": TID, "variable_zc_phone_attempt": a, "variable_zc_phone_source": "group",
             "variable_domain_name": "acme.test", "variable_call_timeout": "15", "Application": "bridge",
             "Application-Data": f"[x]user/1001@acme.test,[x]pickup/zcphone_1001_{a}@acme.test,[x]error/USER_BUSY,"
                                 f"[x]pickup/zcphone_1003_{a}@acme.test,loopback/app=park"}
        await self.ctl.phone_alert(e, "CHANNEL_EXECUTE", CALL)
        self.assertEqual([(o["extension"], o["source"], o["seconds"]) for o in self.offers()],
                         [("1001", "group", 15), ("1003", "group", 15)])
        await self.ctl.phone_alert({"Application": "bridge"}, "CHANNEL_EXECUTE_COMPLETE", CALL)
        self.assertEqual([o["extension"] for o in self.offers(False)], ["1001", "1003"])


if __name__ == "__main__":
    unittest.main()
