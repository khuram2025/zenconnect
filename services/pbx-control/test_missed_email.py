"""Synthetic A-leg and fake SMTP only. No network or production addresses."""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from test_queue_followups import CALL, TID, FakeJs, Smtp, pc, qn


class Missed(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for m in [patch.object(qn, "ZEN", self.root),
                  patch.dict(os.environ, SMTP_HOST="capture.test", MISSED_CALL_EMAIL="on", SMTP_FROM="pbx@example.test")]:
            m.start()
            self.addCleanup(m.stop)
        self.ctl = pc.Control(None, FakeJs())
        self.smtp = Smtp()
        self.mail = self.ctl.mailer = qn.Mailer(self.ctl, self.root / "spool", self.smtp)
        self.policy()
        self.e = {"Unique-ID": CALL, "Caller-Caller-ID-Number": "1003", "variable_zc_tenant_id": TID,
                  "variable_zc_xsid": "5", "variable_dialed_extension": "1004", "variable_zc_xcase": "no_answer",
                  "variable_zen_route": "voicemail", "variable_bridge_epoch": "0", "Hangup-Cause": "NORMAL_CLEARING"}

    def policy(self, **kwargs):
        entry = dict(tenant_id=TID, extension="1004", user_id="owner", email="user@example.test", missed_call_email=True)
        entry.update(kwargs)
        (self.root / "ext-status.json").write_text(json.dumps({"extensions": {"5": entry}}))

    async def hangup(self, direction="internal", answered=None, **event):
        call = self.ctl.calls[CALL] = pc.Call(TID, direction)
        call.answered_by = answered
        call.started = True
        await self.ctl.on_a_leg({**self.e, **event}, "CHANNEL_HANGUP_COMPLETE", CALL, call)
        self.assertNotIn(CALL, self.ctl.calls)

    async def test_company_mail_handoff(self):
        self.mail.policies[TID] = {"missed_call": True}
        with patch.dict(os.environ, SMTP_HOST="", MISSED_CALL_EMAIL="off"):
            await self.hangup()
            job, = self.mail.jobs()
            self.assertTrue(job["company_relay"])
            with patch.object(self.mail, "submit", side_effect=["pending", "accepted"]):
                await self.mail.flush()
                self.assertEqual(len(self.mail.jobs()), 1)
                await self.mail.flush(now=job["created"] + 60)
                self.assertEqual(self.mail.jobs(), [])
                self.assertFalse(self.smtp.sent)

    async def test_voicemail_and_duplicate(self):
        await self.hangup(**{"Caller-Channel-Answered-Time": "1234567890"})
        await self.hangup()
        self.assertEqual(len(self.mail.jobs()), 1)
        await self.mail.flush()
        msg, = self.smtp.sent
        self.assertEqual(msg["To"], "user@example.test")
        self.assertIn("1003", msg.get_content())
        self.assertFalse(msg.is_multipart())
        self.assertEqual(self.mail.jobs(), [])

    async def test_busy_and_withheld(self):
        await self.hangup("inbound", variable_zc_xcase="busy", variable_privacy_hide_number="true")
        await self.mail.flush()
        msg, = self.smtp.sent
        self.assertNotIn("1003", msg.get_content())

    async def test_cancel(self):
        await self.hangup(variable_zc_xcase="", **{"Hangup-Cause": "ORIGINATOR_CANCEL"})
        self.assertEqual(len(self.mail.jobs()), 1)

    async def test_exclusions(self):
        for change in (dict(answered="1004"), dict(direction="outbound"), dict(variable_zc_queue_id="q"),
                       dict(variable_bridge_epoch="10"), dict(variable_bridge_uuid=CALL),
                       dict(variable_originate_disposition="SUCCESS"), dict(variable_zc_tenant_id="other"),
                       dict(variable_zc_xsid="6"), dict(variable_dialed_extension="1002"),
                       dict(variable_zen_route="forward_queue"), {"Caller-Caller-ID-Number": "1004"}):
            await self.hangup(**change)
        self.assertEqual(self.mail.jobs(), [])

    async def test_recipient(self):
        for change in (dict(missed_call_email=False), dict(user_id=None), dict(tenant_id="wrong"),
                       dict(email="a@demo.invalid"), dict(email="x@x.test\nBcc: other@example.test")):
            self.policy(**change)
            await self.hangup()
        self.assertEqual(self.mail.jobs(), [])

    async def test_off(self):
        for change in (dict(SMTP_HOST=""), dict(MISSED_CALL_EMAIL="off")):
            with patch.dict(os.environ, **change):
                await self.hangup()
        self.assertEqual(self.mail.jobs(), [])

    async def test_change_after_retry(self):
        self.smtp.down = True
        await self.hangup(variable_zc_xcase="offline")
        await self.mail.flush()
        job, = self.mail.jobs()
        self.assertEqual(job["tries"], 1)
        self.smtp.down = False
        self.policy(user_id="new-owner")
        await self.mail.flush(job["next_at"] + 1)
        self.assertEqual(self.smtp.sent, [])
        self.assertEqual(self.mail.jobs(), [])
