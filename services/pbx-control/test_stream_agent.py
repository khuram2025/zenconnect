"""A stream that hears only the agent (legs: agent): which leg that is, payments there, and what is left when it does not begin.

Run in services/pbx-control: python -m unittest -v test_stream_agent
"""
import asyncio
import unittest
from unittest import mock

import pbx_control as pc
from test_queue_parity import CALL, TID, Base

AGENT = "aaaa1111-0000-4000-8000-000000000111"
NEXT = "bbbb2222-0000-4000-8000-000000000222"
THIRD = "cccc3333-0000-4000-8000-000000000333"


class AgentStream(Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.v, self.real = self.esl.vars, self.esl.api
        for u in (AGENT, NEXT, THIRD):
            self.v[u] = {"zc_tenant_id": TID}
        self.open, self.posts, self.heard, self.on = {}, [], [], {}

        async def gw(method, path, body=None):
            self.posts.append((method, path))
            if path == "/stats":
                return 200, {"streams": list(self.open.values())}
            if method == "POST" and path == "/streams":
                self.open[body["stream_id"]] = body
                self.step("registered")
                return 201, {}
            if method == "DELETE":
                self.open.pop(path.rsplit("/", 1)[-1], None)
            return 200, {}

        async def api(cmd):
            for part, reply in self.on.items():
                if part in cmd and part != "registered":
                    if isinstance(reply, str):
                        return reply
                    if isinstance(reply, Exception):
                        raise reply
                    reply()
                    await asyncio.sleep(0)
            if cmd.startswith("originate "):
                self.heard.append(cmd.split("&eavesdrop(")[-1].strip(")"))
            return await self.real(cmd)
        self.ctl.gw, self.esl.api = gw, api

    def step(self, name):
        if name in self.on:
            self.on[name]()

    def bond(self, a, b):
        """As FreeSWITCH does: both variables on both legs, and signal_bond alone goes when a connection ends."""
        for u in (a, b):
            old = self.v.get(self.v[u].pop("signal_bond", None))
            if old:
                old.pop("signal_bond", None)
        for u, o in ((a, b), (b, a)):
            self.v[u] |= {"signal_bond": o, "bridge_uuid": o}

    async def start(self, legs="agent"):
        return await self.ctl.media_stream_start(TID, {"call_id": CALL, "mode": "listen", "legs": legs, "url": "ws://127.0.0.1:9/x"})

    async def refused(self):
        self.assertFalse((await self.start())["ok"])
        self.assertEqual((self.open, self.ctl.streams, self.ctl.stream_legs, self.heard), ({}, {}, {}, []))
        for u in (CALL, AGENT, NEXT, THIRD):
            self.assertFalse([k for k in self.v[u] if k.startswith("execute_on_")])

    async def test_the_agent_who_is_on_the_call_now(self):
        self.bond(CALL, AGENT)
        self.bond(CALL, NEXT)  # transferred
        self.assertTrue((await self.start())["ok"])
        self.assertEqual(self.heard, [NEXT])

    async def test_no_agent_on_the_call(self):
        await self.refused()
        self.bond(CALL, AGENT)
        self.v[CALL].pop("signal_bond"), self.v[AGENT].pop("signal_bond")  # the caller waits again
        await self.refused()
        self.bond(AGENT, THIRD)
        await self.refused()

    async def test_a_call_that_was_connected_just_now(self):
        """FreeSWITCH tells of the connection a moment before it sets the variables."""
        self.ctl.bridged_to[CALL] = AGENT
        asyncio.get_running_loop().call_later(0.05, self.bond, CALL, AGENT)
        self.assertTrue((await self.start())["ok"])
        self.assertEqual(self.heard, [AGENT])

    async def test_a_transfer_while_it_starts(self):
        for at in ("registered", "read_rate"):
            with self.subTest(at):
                self.bond(CALL, AGENT)
                self.on = {at: lambda: self.bond(AGENT, THIRD)}
                await self.refused()

    async def test_a_transfer_while_the_gateway_is_called(self):
        self.bond(CALL, AGENT)

        def moved():
            self.bond(AGENT, THIRD)
            asyncio.ensure_future(self.ctl.agent_moved(AGENT, THIRD))
        self.on = {"originate ": moved}
        self.assertFalse((await self.start())["ok"])
        self.assertEqual((self.open, self.ctl.streams, self.ctl.stream_legs), ({}, {}, {}))
        self.assertTrue(self.esl.sent("uuid_kill"))

    async def test_nothing_is_left_when_freeswitch_refuses_or_is_silent(self):
        self.bond(CALL, AGENT)
        for on in ({"originate ": "-ERR temporary"}, {"originate ": TimeoutError()}, {"read_rate": TimeoutError()},
                   {"setvar " + AGENT + " execute_on_pre_bridge_": "-ERR temporary"}):
            with self.subTest(on):
                self.on = on
                await self.refused()

    async def test_it_ends_when_the_agent_has_another_caller(self):
        self.bond(CALL, AGENT)
        self.assertTrue((await self.start())["ok"])
        leg = next(iter(self.ctl.stream_legs))
        await self.ctl.agent_moved(CALL, AGENT)
        self.assertEqual(len(self.open), 1)  # the same two again
        await self.ctl.agent_moved(AGENT, THIRD)
        self.assertEqual((self.open, self.ctl.streams, self.ctl.stream_legs), ({}, {}, {}))
        self.assertTrue(self.esl.sent(f"uuid_kill {leg}"))
        self.assertNotIn(f"execute_on_pre_bridge_{leg}", self.v[AGENT])

    async def test_a_connection_that_is_reported_on_the_agents_leg(self):
        """FreeSWITCH reports it on the first leg only (measured: uuid_bridge from the agent's leg, and *4)."""
        self.ctl.agent_legs[AGENT] = {"call_id": CALL, "extension": "1001", "joined": True, "answered": True, "tid": TID}
        for a, b in ((AGENT, THIRD), (THIRD, AGENT)):
            with self.subTest(first=a):
                self.bond(CALL, AGENT)
                self.assertTrue((await self.start())["ok"])
                self.ctl.payment_follows = mock.AsyncMock()
                self.ctl.denials.bridged = mock.Mock()
                self.ctl.monitors.bridged = mock.Mock()
                self.ctl.calls[THIRD] = pc.Call(TID, "inbound")
                await self.ev("CHANNEL_BRIDGE", a, **{"Bridge-A-Unique-ID": a, "Bridge-B-Unique-ID": b})
                self.assertEqual((self.open, self.ctl.streams), ({}, {}))
                self.ctl.payment_follows.assert_awaited_once_with(a, b)
                self.ctl.denials.bridged.assert_called_once_with(a, b)
                self.ctl.monitors.bridged.assert_called_once_with(a, b)
                self.assertEqual(self.ctl.bridged_to.pop(THIRD), AGENT)

    async def test_the_stream_of_the_whole_call_goes_on(self):
        self.bond(CALL, AGENT)
        self.assertTrue((await self.start("both"))["ok"])
        self.assertEqual(self.heard, [CALL])
        await self.ctl.agent_moved(CALL, NEXT)
        await self.ctl.agent_moved(AGENT, THIRD)
        self.assertEqual(len(self.open), 1)

    async def test_a_payment_on_the_agents_leg(self):
        self.bond(CALL, AGENT)
        self.v[AGENT]["zc_pci_paused"] = "true"
        sid = (await self.start())["stream_id"]
        self.assertLess(self.posts.index(("POST", f"/streams/{sid}/pause")), len(self.posts))
        self.assertEqual(self.ctl.call_streams(AGENT), [sid])

    async def test_a_payment_finds_it_by_the_leg_it_hears(self):
        self.bond(CALL, AGENT)
        sid = (await self.start())["stream_id"]
        self.assertEqual(await self.ctl.streams_on([THIRD, AGENT]), [sid])
        self.ctl.streams.clear()  # this service started again: only the gateway knows
        self.assertEqual(await self.ctl.streams_on([THIRD, AGENT]), [sid])
        self.assertEqual(await self.ctl.streams_on([THIRD]), [])

    async def begun(self, restart=True):
        self.bond(CALL, AGENT)
        sid = (await self.start())["stream_id"]
        self.leg = next(iter(self.ctl.stream_legs))
        if restart:
            self.ctl.streams.clear(), self.ctl.stream_legs.clear(), self.ctl.bridged_to.clear()
        return sid

    async def check(self):
        await asyncio.wait_for(self.ctl.check_agent_streams(self.ctl.monitors.sockets), 5)

    async def test_after_a_restart_it_ends_when_the_agent_moves(self):
        sid = await self.begun()
        await self.check()
        self.assertEqual((list(self.open), self.ctl.streams[sid]["tid"], self.ctl.stream_legs), ([sid], TID, {self.leg: sid}))
        self.assertEqual((await self.ctl.media_stream_stop("another", {"stream_id": sid}))["code"], "tenant_mismatch")
        self.bond(AGENT, THIRD)
        await asyncio.gather(self.ctl.agent_moved(AGENT, THIRD), self.ctl.agent_moved(THIRD, AGENT))
        self.assertEqual((self.open, self.ctl.streams, self.posts.count(("DELETE", f"/streams/{sid}"))), ({}, {}, 1))
        self.assertNotIn(f"execute_on_pre_bridge_{self.leg}", self.v[AGENT])

    async def test_a_move_that_was_missed(self):
        for restart in (True, False):
            with self.subTest(restart=restart):
                await self.begun(restart)
                self.bond(AGENT, THIRD)
                await self.check()
                self.assertEqual((self.open, self.ctl.streams), ({}, {}))
                self.assertTrue(self.esl.sent(f"uuid_kill {self.leg}"))

    async def test_a_good_stream_goes_on_whatever_does_not_answer(self):
        sid = await self.begun()
        good, left = self.ctl.gw, [500, TimeoutError(), 200]

        async def gw(method, path, body=None):
            st = left.pop(0) if path == "/stats" and left else 200
            if isinstance(st, Exception):
                raise st
            return (await good(method, path, body)) if st == 200 else (st, {})
        self.ctl.gw, self.on = gw, {f"uuid_getvar {AGENT} signal_bond": TimeoutError()}
        asyncio.get_running_loop().call_later(0.05, self.on.clear)
        with mock.patch.object(pc, "STREAM_RETRY_S", 0.01):
            await self.check()
        self.assertEqual((list(self.open), list(self.ctl.streams), self.posts.count(("DELETE", f"/streams/{sid}"))), ([sid], [sid], 0))
        self.v[CALL].pop("signal_bond"), self.v[AGENT].pop("signal_bond")  # on hold, or just between two states
        await self.check()
        self.assertEqual(list(self.open), [sid])

    async def test_its_end_is_tried_until_it_is_confirmed(self):
        sid = await self.begun(restart=False)
        good, silent = self.ctl.gw, [True]

        async def gw(method, path, body=None):
            if method == "DELETE" and silent[0]:
                self.posts.append((method, path))
                raise TimeoutError()
            return await good(method, path, body)
        self.ctl.gw, self.on = gw, {"uuid_kill": TimeoutError()}
        with mock.patch.object(pc, "STREAM_RETRY_S", 0.01):
            await self.ctl.agent_moved(AGENT, THIRD)
            self.assertEqual((self.ctl.streams, list(self.open)), ({}, [sid]))
            self.assertEqual(await self.ctl.streams_on([AGENT]), [sid])  # a payment still finds it
            await asyncio.sleep(0.05)
            silent[0] = False
            await asyncio.sleep(0.05)
        n = self.posts.count(("DELETE", f"/streams/{sid}"))
        self.assertEqual((self.open, n > 2), ({}, True))
        await asyncio.sleep(0.03)
        self.assertEqual(self.posts.count(("DELETE", f"/streams/{sid}")), n)

    async def test_freeswitch_ends_it_by_itself(self):
        """The command on the agent's leg, which also runs while this service is down: not for the call it was started on."""
        await self.begun()
        run = self.v[AGENT][f"execute_on_pre_bridge_{self.leg}"]
        self.assertTrue(run.endswith(f"${{uuid_kill(${{cond(${{bridge_uuid}} == {CALL} ? none : {self.leg})}})}}"), run)
        self.assertTrue((await self.start("both"))["ok"])
        name, = [k for k in self.v[CALL] if k.startswith("execute_on_pre_bridge_")]
        self.assertNotIn("? none :", self.v[CALL][name])  # one of the whole call goes on after a transfer


if __name__ == "__main__":
    unittest.main()
