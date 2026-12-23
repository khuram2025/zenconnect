"""A payment pause after a restart of pbx-control: streams that the new process did not start.

Run in services/pbx-control: python -m unittest -v test_payment_restart
"""
import unittest

import test_monitor
from test_monitor import CALL, TID

OTHER_CALL = "cccccccc-0000-4000-8000-000000000001"


class PaymentRestart(test_monitor.Monitoring):
    for _name in dir(test_monitor.Monitoring):  # only its helpers; its own tests run in test_monitor
        if _name.startswith("test_"):
            locals()[_name] = None

    def gateway(self, streams, status=200):
        self.asked = []

        async def gw(method, path, _body=None):
            self.asked.append((method, path))
            if path == "/stats":
                if isinstance(status, type):
                    raise status()
                return status, {"streams": streams}
            return 200, {}
        self.ctl.gw = gw

    async def pause(self, on=True):
        return await self.ctl.pci(TID, {"call_id": CALL}, on)

    async def test_a_stream_from_before_the_restart_is_paused_and_resumed(self):
        self.gateway([{"stream_id": "old", "call_id": CALL, "closed": False}, {"stream_id": "other", "call_id": OTHER_CALL, "closed": False},
                      {"stream_id": "over", "call_id": CALL, "closed": True}])
        rep = await self.pause()
        self.assertEqual((rep["ok"], rep["streams"]), (True, 1))
        rep = await self.pause(False)
        self.assertEqual((rep["ok"], rep["streams"]), (True, 1))
        self.assertEqual([p for m, p in self.asked if m == "POST"], ["/streams/old/pause", "/streams/old/resume"])

    async def test_a_gateway_that_does_not_say_fails_the_pause(self):
        for streams, status in (([], TimeoutError), ([], 500), ([{"stream_id": "old", "closed": False}], 200)):
            with self.subTest(streams=streams, status=status):
                self.gateway(streams, status)
                rep = await self.pause()
                self.assertEqual((rep["ok"], rep["code"], rep["failed"]), (False, "not_hidden", ["stream"]))

    async def test_without_a_gateway_there_are_no_streams(self):
        self.gateway([], ConnectionRefusedError)
        self.assertTrue((await self.pause())["ok"])


if __name__ == "__main__":
    unittest.main()
