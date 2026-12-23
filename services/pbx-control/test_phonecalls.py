"""Browser phone in pbx-control: calls kept over a page refresh, and call parking (phonecalls.py). Fake event socket and
fake NATS; no FreeSWITCH, no network.

Run: python -m unittest -v test_phonecalls   (needs nats-py, as in the Dockerfile)
"""
import asyncio
import json
import unittest
from unittest import mock

import phonecalls
import pbx_control as pc
from test_queue_parity import TID, Base

MINE = "11111111-2222-4333-8444-555555555555"
OTHER = "22222222-2222-4333-8444-555555555555"
THEIRS = "33333333-2222-4333-8444-555555555555"
OTHER_TENANT = "00000000-2d3a-4b5c-8d9e-0a1b2c3d4e5f"


class Phone(Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.lot, self.packets, self.valet_ok = [], None, "+OK"
        self.esl.vars |= {MINE: {"sip_call_id": "mine-1", "bridge_uuid": OTHER}, OTHER: {}, THEIRS: {"sip_call_id": "theirs-1", "bridge_uuid": OTHER}}
        plain = self.esl.api

        async def api(cmd):
            if cmd == "show channels as json":
                self.esl.cmds.append(cmd)
                return json.dumps({"rows": [
                    {"uuid": MINE, "presence_id": "1001@acme.test", "name": "sofia/internal/x"},
                    {"uuid": THEIRS, "presence_id": "1002@acme.test", "name": "sofia/internal/y"},
                    {"uuid": OTHER, "cid_num": "+15550100", "context": "public", "name": "sofia/internal/z"}]})
            if cmd.startswith("uuid_exists"):
                return "true"
            if cmd.startswith("valet_info"):
                self.esl.cmds.append(cmd)
                return "<lots>" + "".join(f'<extension uuid="{u}">{s}</extension>' for u, s in self.lot) + "</lots>"
            if cmd.startswith("uuid_transfer"):
                self.esl.cmds.append(cmd)
                return self.valet_ok
            if cmd.startswith("uuid_set_media_stats") and self.packets:
                self.esl.vars[MINE]["rtp_audio_in_media_packet_count"] = str(self.packets.pop(0))
            return await plain(cmd)
        self.esl.api = api
        self.ctl.fc.db.on = True
        self.codes = {"park_auto": "*70", "unpark_slot": None}
        self.ctl.fc.db.park_codes = lambda tid: dict(self.codes)

    async def calls(self, action, ids=("mine-1",), ext="1001", at=1000, tid=TID):
        return await self.ctl.phones.calls(tid, {"extension": ext, "action": action, "sip_call_ids": list(ids), "at": at})

    async def settle(self):
        await asyncio.gather(*self.ctl.phones.grace.values(), return_exceptions=True)
        await asyncio.sleep(0)

    def killed(self):
        return self.esl.sent("uuid_kill")


class Refresh(Phone):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        p = mock.patch.object(phonecalls, "PHONE_GRACE_S", 0.02)
        p.start()
        self.addCleanup(p.stop)

    async def test_a_closed_page_ends_its_call_after_the_grace_time(self):
        self.assertEqual(await self.calls("leaving"), {"ok": True, "calls": 1})
        self.assertEqual(self.killed(), [])
        await self.settle()
        self.assertEqual(self.killed(), [f"uuid_kill {MINE} NORMAL_CLEARING"])
        self.assertEqual(self.ctl.phones.grace, {})

    async def test_a_refreshed_page_keeps_its_call(self):
        await self.calls("leaving")
        self.assertEqual(await self.calls("back", at=2000), {"ok": True, "calls": 1})
        await asyncio.sleep(0.05)
        self.assertEqual(self.killed(), [])

    async def test_a_late_leaving_from_before_the_refresh_is_ignored_but_a_second_refresh_is_not(self):
        with mock.patch.object(phonecalls.time, "time", lambda: 3.0):
            await self.calls("back", at=2000)
            self.assertEqual(await self.calls("leaving", at=1000), {"ok": True, "calls": 0})
            self.assertEqual(await self.calls("leaving", at=2500), {"ok": True, "calls": 1})
        await self.settle()
        self.assertEqual(len(self.killed()), 1)

    async def test_nobody_ends_the_call_of_another_extension_or_company(self):
        await self.calls("leaving", ids=["theirs-1"])
        await self.settle()
        self.assertEqual(self.killed(), [])
        self.assertEqual((await self.calls("leaving", tid=OTHER_TENANT))["code"], "unknown_tenant")

    async def test_a_page_whose_audio_arrives_is_back(self):
        self.packets = [100, 200]
        real = asyncio.sleep
        with mock.patch.object(phonecalls.asyncio, "sleep", lambda s: real(min(s, 0.01))):
            await self.calls("leaving")
            await self.settle()
        self.assertEqual(self.killed(), [])

    async def test_bad_requests(self):
        for req in ({}, {"extension": "1001", "action": "leaving", "sip_call_ids": []},
                    {"extension": "1001", "action": "stay", "sip_call_ids": ["a"]},
                    {"extension": "1001", "action": "back", "sip_call_ids": ["a b\n"]},
                    {"extension": "1001", "action": "back", "sip_call_ids": ["a"] * 9}):
            self.assertEqual((await self.ctl.phones.calls(TID, req))["code"], "invalid", req)


class Park(Phone):
    async def park(self, cid="mine-1", ext="1001", **more):
        return await self.ctl.phones.park(TID, {"extension": ext, "sip_call_id": cid, **more})

    async def test_the_other_party_goes_to_the_first_free_orbit(self):
        self.lot = [(THEIRS, "7001")]
        rep = await self.park(peer="+15550100", peer_name="Dana 'O'\nNeil, x")
        self.assertEqual(rep, {"ok": True, "slot": "7002", "code": "7002"})
        self.assertEqual(self.esl.sent("uuid_transfer"), [f"uuid_transfer {OTHER} 'valet_park:zen_acme.test 7002' inline"])
        v = self.esl.vars[OTHER]
        self.assertEqual((v["zc_park_name"], v["zc_park_number"], v["zc_parked_by"]), ("Dana O Neil x", "+15550100", "1001"))
        # Nobody picks it up: it rings the person who parked it.
        self.assertEqual((v["valet_parking_orbit_exten"], v["valet_parking_orbit_context"]), ("1001", "acme.test"))
        # The orbit just given out is not given twice, even before the call has arrived there.
        self.assertEqual((await self.park())["slot"], "7003")

    async def test_a_company_with_3cx_codes_gets_a_slot_and_its_pick_up_code(self):
        self.codes = {"park_auto": None, "unpark_slot": "*1"}
        self.assertEqual(await self.park(), {"ok": True, "slot": "0", "code": "*10"})
        self.assertIn("'valet_park:zcslot_acme.test 0' inline", self.esl.sent("uuid_transfer")[0])

    async def test_refusals(self):
        self.assertEqual((await self.park("theirs-1"))["code"], "call_gone")
        self.assertEqual((await self.park("mine-1", "1002"))["code"], "call_gone")
        self.assertEqual((await self.park("x\ny"))["code"], "invalid")
        self.lot = [(THEIRS, str(n)) for n in range(7001, 7100)]
        self.assertEqual((await self.park())["code"], "park_full")
        self.codes = {}
        self.assertEqual((await self.park())["code"], "park_off")
        self.codes, self.lot = {"park_auto": "*70"}, []
        del self.esl.vars[MINE]["bridge_uuid"]
        self.assertEqual((await self.park())["code"], "not_connected")
        self.assertEqual(self.esl.sent("uuid_transfer"), [])

    async def test_a_call_that_ends_while_parking_frees_the_orbit(self):
        self.valet_ok = "-ERR No such channel!"
        self.assertEqual((await self.park())["code"], "call_gone")
        self.valet_ok = "+OK"
        self.assertEqual((await self.park())["slot"], "7001")

    async def test_the_list_of_parked_calls(self):
        self.lot = [(OTHER, "7002"), (THEIRS, "7001")]
        self.esl.vars[OTHER] |= {"zc_park_name": "Dana", "zc_park_number": "+15550100", "zc_parked_by": "1001", "zc_parked_at": "1700000000"}
        self.esl.vars[THEIRS] |= {"caller_id_number": "1002"}  # parked with *70 on a desk phone
        rep = await self.ctl.phones.parked(TID, {})
        self.assertEqual(rep["calls"], [
            {"slot": "7001", "code": "7001", "number": "1002", "name": None, "parked_at": None, "parked_by": None},
            {"slot": "7002", "code": "7002", "number": "+15550100", "name": "Dana", "parked_at": 1700000000, "parked_by": "1001"}])
        self.codes = {}
        self.assertEqual(await self.ctl.phones.parked(TID, {}), {"ok": True, "enabled": False, "calls": []})

    async def test_the_commands_are_served(self):
        class Msg:
            subject, reply = f"zc.{TID}.pbx.cmd.parked", "_INBOX.1"
            data = json.dumps({"specversion": "1.0", "type": "zc.pbx.cmd.parked", "tenantid": TID, "data": {}}).encode()

            async def respond(self, body):
                self.answer = json.loads(body)
        m = Msg()
        await self.ctl.on_command(m)
        self.assertEqual(m.answer, {"ok": True, "enabled": True, "calls": []})


if __name__ == "__main__":
    unittest.main()
