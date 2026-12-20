"""AI agent campaigns in pbx-control (ADR 0012 section 10): call.cmd.dial with on_answer type ai_agent. A live
answer (after AMD) opens a voice agent session with the customer as the caller; a machine never reaches the AI;
when the voice runtime does not answer the caller goes to the campaign's fallback queue. Fake event socket and
fake NATS; synthetic +999 numbers only.

Run: python -m unittest -v test_dial_ai
"""
import asyncio
import json
import unittest

import test_queue_parity as tq

pc = tq.pc
TID, CALL = tq.TID, tq.CALL
CUSTOMER = "+99900100001"

AI_OA = {"type": "ai_agent", "value": "renewals", "language": "en",
         "node": {"disclosure_required": True, "greeting": {"en": "Hello from Northwind."}},
         "inputs": {"direction": "outbound", "campaign": "Renewals", "attempt_id": "a1"},
         "fallback": {"type": "queue", "value": "8050"}}


class FakeNc:
    def __init__(self, reply=None):
        self.reply, self.requests = reply, []

    async def request(self, subject, body, timeout=None):
        self.requests.append((subject, json.loads(body)))
        if self.reply is None:
            raise asyncio.TimeoutError()

        class M:
            data = json.dumps(self.reply).encode()
        return M()


class CleanOnAnswer(unittest.TestCase):
    def setUp(self):
        self.ctl = pc.Control(None, None)

    def test_ai_agent_accepted(self):
        got = self.ctl.clean_on_answer(AI_OA)
        self.assertEqual(got["ai_agent"]["value"], "renewals")
        self.assertEqual(got["ai_agent"]["fallback"], {"type": "queue", "value": "8050"})
        self.assertTrue(got["ai_agent"]["node"]["disclosure_required"])

    def test_bad_ai_agent_refused(self):
        for bad in ({**AI_OA, "value": "Bad Agent"}, {**AI_OA, "language": "english!"},
                    {**AI_OA, "fallback": {"type": "extension", "value": "1001"}}, {**AI_OA, "node": "x"},
                    {**AI_OA, "inputs": {f"k{i}": i for i in range(50)}}):
            self.assertIsNone(self.ctl.clean_on_answer(bad), bad)

    def test_queue_unchanged(self):
        self.assertEqual(self.ctl.clean_on_answer({"type": "queue", "value": "8050", "max_wait_seconds": 30}),
                         {"queue_number": "8050", "max_wait_seconds": 30})


class DialAnswered(tq.Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.esl.vars[CALL] = {"zc_tenant_id": TID, "caller_id_number": "+99900000001", "destination_number": CUSTOMER}
        self.ctl.dials[CALL] = {"tid": TID, "to": CUSTOMER, "dom": "acme.test", "amd": None,
                                "on_answer": self.ctl.clean_on_answer(AI_OA), "origin": {"connector": "dialer", "record_id": "a1"}}

    async def test_live_answer_opens_a_session_for_the_customer(self):
        nc = FakeNc({"ok": True, "url": "ws://va/x", "token": "t", "session_id": "s1"})
        self.ctl.nc = nc
        started = []

        async def stream(tid, req, ai=None):
            started.append((req, ai))
            return {"ok": True, "stream_id": "st1"}
        self.ctl.media_stream_start = stream
        await self.ctl.dial_answered(CALL)
        subj, env = nc.requests[0]
        self.assertEqual(subj, f"zc.{TID}.voice.cmd.session_open")
        data = env["data"]
        self.assertEqual(data["agent_id"], "renewals")
        self.assertEqual(data["caller_number"], CUSTOMER)          # the customer, not our caller ID
        self.assertEqual(data["called_number"], "+99900000001")
        self.assertTrue(data["node"]["disclosure_required"])
        self.assertEqual(data["inputs"]["direction"], "outbound")
        self.assertEqual(data["language"], "en")
        req, ai = started[0]
        self.assertEqual(ai["fallbacks"], [{"type": "queue", "value": "8050"}])  # no voicemail for a callee
        ev = self.events("ai_started")
        self.assertEqual((ev[0]["agent_id"], ev[0]["session_id"]), ("renewals", "s1"))
        self.assertFalse(self.esl.sent("uuid_transfer"))            # no queue entry

    async def test_runtime_down_goes_to_the_fallback_queue(self):
        self.ctl.nc = FakeNc(None)
        self.ctl.calls[CALL] = pc.Call(TID, "outbound")
        await self.ctl.dial_answered(CALL)
        ev = self.events("ai_unavailable")
        self.assertEqual(ev[0]["reason"], "no_reply")
        self.assertEqual(ev[0]["fallback"], "queue:8050")
        self.assertTrue(any(c.startswith(f"uuid_transfer {CALL} 8050 XML acme.test") for c in self.esl.cmds), self.esl.cmds)

    async def test_machine_never_reaches_the_ai(self):
        self.ctl.dials[CALL]["amd"] = {"enabled": True, "machine_action": "hangup"}
        nc = FakeNc({"ok": True})
        self.ctl.nc = nc

        async def amd(tid, call_id):
            return {"result": "machine", "detect_ms": 900}
        self.ctl.amd = amd
        await self.ctl.dial_answered(CALL)
        self.assertFalse(nc.requests)
        self.assertTrue(self.esl.sent(f"uuid_kill {CALL}"))
        self.assertEqual(self.events("amd")[0]["result"], "machine")


if __name__ == "__main__":
    unittest.main()
