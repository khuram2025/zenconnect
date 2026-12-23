"""Agent desktop commands and busy agents in pbx-control (ADR 0004, 0005): only someone on the call may control
it, every command is answered with what happened, and an agent on another call is not rung. Fake event socket and
fake NATS; no FreeSWITCH, no network.

Run: python -m unittest -v test_desktop   (needs nats-py, as in the Dockerfile)
"""
import asyncio
import json
import unittest
import unittest.mock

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

    async def test_an_agent_hides_their_call_for_a_payment(self):
        self.call("inbound", "1001", peer="1001")
        self.ctl.monitors.adopted = True  # no supervisor is on any call
        for action in ("payment_start", "payment_end"):
            self.assertEqual((await self.cmd(action, "1002"))["code"], "not_your_call")
        self.assertEqual(self.events("payment_pause"), [])
        self.assertTrue((await self.cmd("payment_start", "1001"))["ok"])
        self.assertEqual(self.esl.vars[CALL]["zc_pci_paused"], "true")
        self.assertTrue((await self.cmd("payment_end", "1001"))["ok"])
        self.assertEqual(self.esl.vars[CALL]["zc_pci_paused"], "false")
        self.assertEqual([(p["paused"], p["confirmed"]) for p in self.events("payment_pause")], [(True, True), (False, True)])

    async def bridged(self, a, b, tries=3):
        with unittest.mock.patch.object(pc, "OWN_TRIES", tries), unittest.mock.patch.object(pc.asyncio, "sleep", self.nap):
            await self.ctl.payment_follows(a, b)
            await asyncio.gather(*self.ctl.saying.values())

    async def nap(self, _s):
        self.naps = getattr(self, "naps", 0) + 1
        if self.naps == 2:
            self.on_nap()

    def on_nap(self):
        pass

    async def test_the_next_agent_is_told_of_a_payment_that_is_transferred(self):
        self.call("inbound", "1001", peer="1001")
        self.ctl.monitors.adopted = True
        self.esl.vars[PEER] = {"dialed_user": "1002", "dialed_domain": "acme.test"}
        api = self.esl.api

        async def exists(cmd):
            return "true" if cmd.startswith("uuid_exists") else await api(cmd)
        self.esl.api = exists
        await self.bridged(CALL, PEER)
        self.assertEqual(self.events("payment_pause"), [])  # no payment
        await self.cmd("payment_start", "1001")
        for legs in ((CALL, PEER), (PEER, CALL)):  # FreeSWITCH may name either first
            await self.bridged(*legs)
            told = self.events("payment_pause")[-1]
            self.assertEqual((told["call_id"], told["paused"], told["confirmed"], told["extension"]), (CALL, True, True, "1002"))
        said = len(self.events("payment_pause"))
        self.esl.vars[PEER]["dialed_domain"] = "globex.test"  # not an extension of this company
        await self.bridged(CALL, PEER)
        self.assertEqual(len(self.events("payment_pause")), said)

    async def test_the_customers_leg_of_a_call_that_an_agent_placed_goes_on_with_the_payment(self):
        leg = "77777777-0000-4000-8000-000000000007"
        self.call("outbound", "1001")
        self.ctl.monitors.adopted = True
        self.esl.vars[CALL]["signal_bond"] = leg
        self.esl.vars[leg] = {"direction": "outbound"}  # FreeSWITCH has no company on it
        self.esl.vars[PEER] = {"dialed_user": "1002", "dialed_domain": "acme.test"}
        api, gone = self.esl.api, set()

        async def exists(cmd):
            u = cmd.split()[1]
            if cmd.startswith("uuid_exists"):
                return "false" if u in gone else "true"
            return "-ERR No such channel!" if u in gone else await api(cmd)
        self.esl.api = exists
        self.assertTrue((await self.cmd("payment_start", "1001"))["ok"])
        said = len(self.events("payment_pause"))
        await self.bridged(leg, PEER, tries=1)  # the first agent only asks a colleague: the call is still theirs
        self.assertEqual(len(self.events("payment_pause")), said)
        self.assertEqual(self.esl.vars[PEER]["zc_pci_paused"], "true")  # but the colleague's leg is hidden at once
        self.naps, self.on_nap = 0, lambda: (gone.add(CALL), self.ctl.calls.pop(CALL))  # the hangup comes a little later
        await self.bridged(leg, PEER)
        told = self.events("payment_pause")[-1]
        self.assertEqual((told["call_id"], told["confirmed"], told["extension"]), (leg, True, "1002"))
        self.assertEqual(self.esl.vars[leg]["zc_pci_followed"], "true")
        self.esl.vars[leg]["signal_bond"] = PEER  # and the new agent can end it
        rep = await self.ctl.desktop(TID, "payment_end", {"agent_extension": "1002", "call_id": leg})
        self.assertTrue(rep["ok"], rep)
        self.assertEqual([self.esl.vars[u]["zc_pci_paused"] for u in (leg, PEER)], ["false", "false"])
        await self.ctl.on_event({"Event-Name": "CHANNEL_HANGUP_COMPLETE", "Unique-ID": leg, "variable_zc_pci_tenant": TID,
                                 "variable_zc_pci_followed": "true"})
        await asyncio.gather(*self.ctl.saying.values())
        self.assertTrue(self.events("payment_pause")[-1]["ended"])

    # the colleague's own call to the agent, which the agent then joins to the customer's
    ASKED = {"zc_tenant_id": TID, "direction": "inbound", "zc_caller_ext": "1003"}

    async def test_a_colleague_who_had_called_the_agent_can_end_the_payment(self):
        for known in (True, False):  # with and without a restart of this service during the call
            with self.subTest(known=known):
                self.esl.vars[CALL] = {"zc_tenant_id": TID, "direction": "inbound"}
                self.esl.vars[PEER] = dict(self.ASKED)
                self.call("inbound", "1001", peer="1001")
                asked = self.ctl.calls[PEER] = pc.Call(TID, "internal")
                asked.add_ext("1003")
                asked.add_ext("1001")
                asked.peer_ext = "1001"
                self.ctl.monitors.adopted = True
                api = self.esl.api

                async def exists(cmd):
                    return "true" if cmd.startswith("uuid_exists") else await api(cmd)
                with unittest.mock.patch.object(self.esl, "api", exists):
                    self.assertTrue((await self.cmd("payment_start", "1001"))["ok"])
                    self.esl.vars[CALL]["signal_bond"], self.esl.vars[PEER]["signal_bond"] = PEER, CALL
                    if known:
                        await self.ev("CHANNEL_BRIDGE", CALL, **{"Bridge-A-Unique-ID": CALL, "Bridge-B-Unique-ID": PEER,
                                                                 "Other-Leg-Destination-Number": "1001"})
                        self.assertEqual((self.ctl.calls[CALL].peer_ext, asked.peer_ext), ("1003", None))
                    else:
                        self.ctl.calls.clear()
                    await self.bridged(CALL, PEER)
                    told = self.events("payment_pause")[-1]
                    self.assertEqual((told["call_id"], told["confirmed"], told["extension"]), (CALL, True, "1003"))
                    self.assertEqual((await self.cmd("payment_end", "1001"))["code"], "not_your_call")
                    self.assertTrue((await self.cmd("payment_end", "1003"))["ok"])
                self.assertEqual([self.esl.vars[u]["zc_pci_paused"] for u in (CALL, PEER)], ["false", "false"])

    async def test_a_colleague_who_had_called_an_agent_with_an_outgoing_call_can_end_the_payment(self):
        leg = "77777777-0000-4000-8000-000000000007"
        self.call("outbound", "1001")
        self.ctl.monitors.adopted = True
        self.esl.vars[CALL]["signal_bond"] = leg
        self.esl.vars[leg] = {"direction": "outbound"}
        self.esl.vars[PEER] = dict(self.ASKED)
        api, gone = self.esl.api, set()

        async def exists(cmd):
            u = cmd.split()[1]
            if cmd.startswith("uuid_exists"):
                return "false" if u in gone else "true"
            return "-ERR No such channel!" if u in gone else await api(cmd)
        self.esl.api = exists
        self.assertEqual((await self.ctl.pci(TID, {"call_id": leg}, True))["code"], "call_gone")  # only a payment gives it a company
        self.assertTrue((await self.cmd("payment_start", "1001"))["ok"])
        gone.add(CALL)
        self.ctl.calls.clear()
        self.esl.vars[leg]["signal_bond"], self.esl.vars[PEER]["signal_bond"] = PEER, leg
        await self.bridged(PEER, leg)
        told = self.events("payment_pause")[-1]
        self.assertEqual((told["call_id"], told["confirmed"], told["extension"]), (leg, True, "1003"))
        self.assertEqual((await self.ctl.pci("99999999-0000-4000-8000-000000000009", {"call_id": leg}, False))["code"], "tenant_mismatch")
        self.assertEqual((await self.cmd("payment_end", "1001", call_id=leg))["code"], "not_your_call")
        self.assertTrue((await self.cmd("payment_end", "1003", call_id=leg))["ok"])
        self.assertEqual([self.esl.vars[u]["zc_pci_paused"] for u in (leg, PEER)], ["false", "false"])

    async def test_the_number_on_a_customers_leg_is_not_the_agent_on_the_call(self):
        """A blind transfer runs the dial plan on that leg, with the number of the agent who placed the call."""
        self.esl.vars[CALL] |= {"direction": "outbound", "zc_caller_ext": "1001", "signal_bond": PEER}
        self.esl.vars[PEER] = {"dialed_user": "1002", "dialed_domain": "acme.test"}
        self.assertEqual(await self.ctl.call_parties(TID, CALL), {"1002"})
        self.esl.vars[PEER] = {"direction": "inbound", "zc_caller_ext": "1003", "zc_tenant_id": "another"}
        self.assertEqual(await self.ctl.call_parties(TID, CALL), set())

    async def test_an_agents_phone_whose_customer_has_gone_does_not_go_on_with_the_payment(self):
        phone = "77777777-0000-4000-8000-000000000007"
        self.esl.vars[phone] = {"zc_pci_paused": "true", "dialed_user": "1001", "dialed_domain": "acme.test"}
        await self.bridged(phone, PEER)
        self.assertEqual((self.events("payment_pause"), self.esl.sent("uuid_setvar")), ([], []))

    async def test_a_payment_that_is_not_hidden_everywhere_says_so(self):
        self.call("inbound", "1001", peer="1001")
        self.ctl.monitors.adopted = True
        api, refused = self.esl.api, ["zc_pci_paused true"]

        async def refuse(cmd):
            return "-ERR no" if any(r in cmd for r in refused) else await api(cmd)
        self.esl.api = refuse
        said = lambda: [(p["paused"], p["confirmed"]) for p in self.events("payment_pause")]
        self.assertEqual((await self.cmd("payment_start", "1001"))["code"], "not_hidden")
        self.assertEqual(said(), [(True, False)])
        refused.clear()
        self.assertTrue((await self.cmd("payment_start", "1001"))["ok"])
        refused.append("zc_pci_paused false")  # the end is refused and everything stays hidden: nothing new to announce
        self.assertEqual((await self.cmd("payment_end", "1001"))["code"], "still_paused")
        self.assertEqual(said(), [(True, False), (True, True)])
        refused.append("zc_pci_paused true")  # now it may be heard
        self.assertEqual((await self.cmd("payment_end", "1001"))["code"], "not_hidden")
        self.assertEqual(said()[2:], [(True, False)])

    async def test_a_slow_payment_does_not_hold_up_another_agent(self):
        free, order = asyncio.Event(), []

        async def slow(m):
            await free.wait()
            order.append(m)
        self.ctl.on_desktop = slow
        await asyncio.wait_for(self.ctl.on_desktop_payment("first"), 1)  # returns at once, so the next message is read
        await asyncio.wait_for(self.ctl.on_desktop_payment("second"), 1)
        self.assertEqual((order, len(self.ctl.payment_tasks)), ([], 2))
        free.set()
        await asyncio.gather(*self.ctl.payment_tasks)
        self.assertEqual(order, ["first", "second"])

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
