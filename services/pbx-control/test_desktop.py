"""Agent desktop commands and busy agents in pbx-control (ADR 0004, 0005): only someone on the call may control
it, every command is answered with what happened, and an agent on another call is not rung. Fake event socket and
fake NATS; no FreeSWITCH, no network.

Run: python -m unittest -v test_desktop   (needs nats-py, as in the Dockerfile)
"""
import json
import unittest

import pbx_control as pc
from test_queue_parity import CALL, TID, Base

PEER = "11111111-2222-4333-8444-555555555555"


class Msg:
    def __init__(self, action, data, tid=TID, reply="_INBOX.1"):
        self.subject, self.reply = f"zc.{TID}.pbx.cmd.{action}", reply
        self.data = json.dumps({"specversion": "1.0", "tenantid": tid, "data": data}).encode()
        self.answer = None

    async def respond(self, body):
        self.answer = json.loads(body)


class Desktop(Base):
    async def cmd(self, action, ext, tid=TID, **data):
        m = Msg(action, {"agent_extension": ext, "call_id": CALL, **data}, tid)
        await self.ctl.on_desktop(m)
        return m.answer

    def call(self, direction="inbound", *exts, peer=None):
        c = pc.Call(TID, direction)
        for x in exts:
            c.add_ext(x)
        c.peer_ext = peer
        self.ctl.calls[CALL] = c
        return c

    async def test_only_the_agent_on_the_call_may_control_it(self):
        self.call("inbound", "1001", peer="1001")
        for action in ("hangup", "hold", "resume", "transfer"):
            rep = await self.cmd(action, "1002", target="1003")
            self.assertEqual(rep["code"], "not_your_call", action)
        self.assertEqual(self.esl.sent("uuid_kill") + self.esl.sent("uuid_hold") + self.esl.sent("uuid_transfer"), [])
        self.assertEqual(await self.cmd("hold", "1001"), {"ok": True})
        self.assertEqual(await self.cmd("hangup", "1001"), {"ok": True})
        self.assertEqual(self.esl.sent("uuid_kill"), [f"uuid_kill {CALL} NORMAL_CLEARING"])

    async def test_an_agent_who_transferred_the_call_is_off_it(self):
        self.call("inbound", "1001", peer="1001")
        self.assertEqual(await self.cmd("transfer", "1001", target="1003"), {"ok": True})
        self.assertEqual((await self.cmd("hangup", "1001"))["code"], "not_your_call")
        self.ctl.bridged_extension([CALL], "1003")
        self.assertEqual((await self.cmd("hangup", "1001"))["code"], "not_your_call")
        self.assertEqual(await self.cmd("hangup", "1003"), {"ok": True})

    async def test_a_queue_call_belongs_to_the_agent_who_answered_until_they_leave(self):
        self.call("inbound")
        await self.ctl.bridge(TID, {"call_id": CALL, "contact_id": "k1", "attempt": 1,
                                    "targets": [{"type": "extension", "value": "1001", "attempt": 1}]})
        leg = next(iter(self.ctl.agent_legs))
        self.assertEqual((await self.cmd("hangup", "1001"))["code"], "not_your_call")  # still ringing
        await self.ev("CHANNEL_ANSWER", leg)
        self.assertEqual(await self.cmd("hold", "1001"), {"ok": True})
        await self.ev("CHANNEL_HANGUP_COMPLETE", leg)
        self.assertEqual((await self.cmd("hangup", "1001"))["code"], "not_your_call")

    async def test_both_ends_of_an_internal_call(self):
        self.call("internal", "1001", "1002", peer="1002")
        self.assertEqual(await self.cmd("hold", "1001"), {"ok": True})
        self.assertEqual(await self.cmd("hold", "1002"), {"ok": True})
        self.assertEqual((await self.cmd("hold", "1003"))["code"], "not_your_call")

    async def test_after_a_restart_freeswitch_says_who_is_on_the_call(self):
        self.esl.vars[CALL]["signal_bond"] = PEER
        self.esl.vars[PEER] = {"dialed_user": "1001", "dialed_domain": "acme.test"}
        self.assertEqual(await self.cmd("hangup", "1001"), {"ok": True})
        self.assertEqual((await self.cmd("hangup", "1002"))["code"], "not_your_call")
        self.esl.vars[PEER]["dialed_domain"] = "globex.test"
        self.assertEqual((await self.cmd("hangup", "1001"))["code"], "not_your_call")

    async def test_replies_say_why(self):
        self.assertEqual((await self.cmd("hangup", "1001", tid="other"))["code"], "invalid")
        self.assertEqual((await self.cmd("answer", "1001"))["code"], "unsupported")
        self.assertEqual((await self.cmd("set_state", "1001", state="wrap_up"))["code"], "invalid")
        self.assertEqual((await self.cmd("set_state", "1001", state="away"))["code"], "no_acd")  # no NATS here
        self.esl.vars.clear()
        self.assertEqual((await self.cmd("hangup", "1001"))["code"], "call_gone")
        m = Msg("hangup", {"agent_extension": "1001", "call_id": CALL}, reply="")
        await self.ctl.on_desktop(m)  # a plain publish still works and gets no reply
        self.assertIsNone(m.answer)

    async def test_a_refused_command_is_not_a_success(self):
        self.call("inbound", "1001", peer="1001")
        real = self.esl.api

        async def api(cmd):
            return "-ERR No such channel!" if cmd.startswith("uuid_hold") else await real(cmd)
        self.esl.api = api
        self.assertEqual((await self.cmd("hold", "1001"))["code"], "failed")


class BusyAgent(Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        real = self.esl.api

        async def api(cmd):
            if cmd == "show channels as json":
                return json.dumps({"rows": [
                    {"name": "sofia/internal/1001@acme.test", "presence_id": "1001@acme.test"},
                    {"name": "sofia/internal/21002@acme.test", "presence_id": "21002@acme.test"},
                    {"name": "sofia/internal/1003@globex.test", "presence_id": "1003@globex.test"}]})
            return await real(cmd)
        self.esl.api = api

    async def test_an_agent_on_another_call_is_not_rung(self):
        rep = await self.ctl.bridge(TID, {"call_id": CALL, "contact_id": "k1", "queue_id": "q1", "attempt": 1,
                                          "target": {"type": "extension", "value": "1001"}})
        self.assertEqual((rep["ok"], rep["code"]), (False, "busy"))
        self.assertEqual(self.esl.sent("bgapi originate"), [])
        failed, = self.events("bridge_failed")
        self.assertEqual((failed["extension"], failed["cause"], failed["attempt"]), ("1001", "busy", 1))
        self.assertEqual(self.ctl.agent_legs, {})

    async def test_ring_all_rings_only_the_free_agents(self):
        rep = await self.ctl.bridge(TID, {"call_id": CALL, "contact_id": "k1", "queue_id": "q1", "attempt": 1, "targets": [
            {"type": "extension", "value": "1001", "attempt": 1}, {"type": "extension", "value": "1002", "attempt": 2},
            {"type": "extension", "value": "1003", "attempt": 3}]})
        self.assertEqual(rep, {"ok": True, "legs": 2})
        self.assertEqual(sorted(x["extension"] for x in self.legs().values()), ["1002", "1003"])
        failed, = self.events("bridge_failed")
        self.assertEqual((failed["extension"], failed["cause"], failed["attempt"]), ("1001", "busy", 1))


class EmergencyMail(Base):
    async def dial(self):
        await self.ctl.on_emergency({"Event-Name": "CUSTOM", "Unique-ID": CALL, "variable_zc_tenant_id": TID,
                                     "variable_zc_tenant": TID, "variable_zc_caller_ext": "1001", "zc_number": "997"})

    async def test_queued_once_per_call_only_when_the_company_asked_for_it(self):
        ran = []

        class Conn:
            def execute(self, sql, args):
                ran.append(args)

        class Db:
            def run(self, fn):
                return fn(Conn())
        self.ctl.fc.db = Db()
        self.ctl.mailer.policies = {TID: {"emergency": False}}
        await self.dial()
        self.assertEqual(ran, [])
        self.assertEqual(self.events("emergency")[0]["number"], "997")
        self.ctl.mailer.policies = {TID: {"emergency": True}}
        await self.dial()
        await self.dial()
        self.assertEqual([json.loads(a[2]) for a in ran], [{"ext": "1001", "number": "997"}] * 2)
        self.assertEqual(ran[0][:2], ran[1][:2])  # the same id: the second insert is dropped


if __name__ == "__main__":
    unittest.main()
