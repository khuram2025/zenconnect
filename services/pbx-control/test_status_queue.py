import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock


class StatusQueueTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        from extstatus import ExtStatus
        self.send = AsyncMock(return_value=True)
        self.status = ExtStatus(SimpleNamespace(fc=SimpleNamespace(agent_state=self.send)))
        self.status.doc = {"12": {"tenant_id": "tenant-a", "extension": "1030",
                                  "log_out_queues": {"away": True, "dnd": True, "available": False}}}

    async def change(self, state):
        await self.status.sync_queue_logout({"zc_xs_12": state})

    async def test_once_per_entry_and_never_auto_login(self):
        await self.change("available")
        self.send.assert_not_called()
        await self.change("away")
        self.status.reset()
        await self.change("away")
        await self.change("available")
        self.send.assert_awaited_once_with("tenant-a", "1030", "logged_out", reason="extension_status")
        await self.change("away")
        self.assertEqual(self.send.await_count, 2)

    async def test_retry_only_while_requested(self):
        self.send.side_effect = [False, True, False]
        for st in ["away", "away", "away", "dnd", "available", "available"]:
            await self.change(st)
        self.assertEqual(self.send.await_count, 3)

    async def test_old_snapshot_and_new_tenant(self):
        x = self.status.doc["12"]
        x.pop("log_out_queues")
        await self.change("away")
        self.send.assert_not_called()
        x["log_out_queues"] = {"away": True}
        await self.change("away")
        x["tenant_id"] = "tenant-b"
        await self.change("away")
        self.assertEqual(self.send.await_count, 2)
        self.send.assert_awaited_with("tenant-b", "1030", "logged_out", reason="extension_status")
