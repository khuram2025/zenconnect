import unittest
from unittest.mock import AsyncMock
from uuid import uuid4

from pbx_control import Control


class PhoneAlert(unittest.IsolatedAsyncioTestCase):
    async def test_offer_scope_deduplication_and_cancellation(self):
        tid, attempt, leg = (str(uuid4()) for _ in range(3))
        c = object.__new__(Control)
        c.tenants = {tid: "example.test"}
        c.publish_core = AsyncMock()
        e = {"variable_zc_tenant_id": tid, "variable_zc_phone_ext": "1234",
             "variable_domain_name": "wrong.test", "variable_zc_phone_attempt": attempt,
             "Application": "bridge", "Application-Data": f"pickup/zcphone_1234_{attempt}@example.test",
             "variable_call_timeout": "28"}
        await c.phone_alert(e, "CHANNEL_EXECUTE", leg)
        c.publish_core.assert_not_called()
        e["variable_domain_name"] = "example.test"
        for _ in range(2):
            await c.phone_alert(e, "CHANNEL_EXECUTE", leg)
        c.publish_core.assert_awaited_once_with(tid, "phone", "offer", {
            "ringing": True, "attempt": attempt, "extension": "1234", "seconds": 28, "source": "direct"
        }, "extension/1234")
        for event in ("CHANNEL_BRIDGE", "CHANNEL_HANGUP_COMPLETE"):
            await c.phone_alert({}, event, leg)
        self.assertEqual(c.publish_core.await_count, 2)
        self.assertFalse(c.publish_core.await_args.args[3]["ringing"])
        self.assertFalse(c._phone_alerts)
