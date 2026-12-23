"""Unit tests for voicemail to text (voicemailtext.py, migration 156): the e-mail waits for the text but never
depends on it, and the text goes when the message goes. Fake event socket, NATS, database and mail server."""
import asyncio
import unittest

import test_queue_followups as qf
import voicemailtext as vt
from test_queue_followups import TID, VM_UUID, Env, vm_event

OTHER_ID = "0190c3c4-7777-7000-8000-000000000009"
OWNER = {"voicemail_email": "notify", "email": "owner@example.test"}
MAIL = {"SMTP_HOST": "mail.example.test", "QUEUE_NOTIFY_EMAIL": None}


class FakeDb:
    on = True

    def __init__(self):
        self.deleted, self.rows, self.down = [], {}, False

    def companies(self):
        return {TID}

    def forget(self, tid, ids):
        if self.down:
            raise OSError("down")
        self.deleted.append((tid, sorted(ids)))
        return len(ids)

    def boxes(self):
        return self.rows


class Base(qf.Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.db = FakeDb()
        self.vt = self.ctl.vmtext = vt.VoicemailText(self.ctl, self.db, "/fs/vm", self.ctl.vmtext.envelope)
        self.vt.companies = {TID}
        self.ctl.xs.doc = {"1": dict(OWNER, domain="acme.test", extension="1001")}

    def bodies(self):
        return [m.get_body(("plain",)).get_content() for m in self.smtp.sent]


class TextInTheMail(Base):
    async def test_mail_carries_the_text(self):
        self.nc.reply = {"ok": True, "text": "أرجو الاتصال بي غدا", "language": "ar"}
        with Env(**MAIL):
            await self.ctl.xs.on_voicemail(vm_event("1001"))
            subject, env = self.nc.requests[0]
            self.assertEqual(subject, f"zc.{TID}.insight.cmd.voicemail_transcribe")
            self.assertEqual((env["type"], env["tenantid"]), ("zc.insight.cmd.voicemail_transcribe", TID))
            self.assertEqual(env["data"], {"message_id": VM_UUID, "extension": "1001",
                                           "path": f"default/acme.test/1001/msg_{VM_UUID}.wav"})
            self.assertEqual(await self.ctl.mailer.flush(), 1)
        self.assertIn("أرجو الاتصال بي غدا", self.bodies()[0])
        self.assertIn("From: Ann +15550100", self.bodies()[0])

    async def test_mail_waits_and_then_goes_without_the_text(self):
        gate = asyncio.Event()

        async def slow(*a, **k):
            await gate.wait()
            return qf.FakeMsg(b'{"ok": true, "text": "too late"}')
        self.nc.request = slow
        with Env(**MAIL):
            task = asyncio.create_task(self.ctl.xs.on_voicemail(vm_event("1001")))
            await self.settle()
            self.assertEqual(await self.ctl.mailer.flush(), 0)   # held
            at = self.ctl.mailer.jobs()[0]["next_at"]
            self.assertEqual(await self.ctl.mailer.flush(now=at + 1), 1)
            gate.set()
            await task
            self.assertEqual(self.ctl.mailer.jobs(), [])          # the late text does not send it twice
        self.assertEqual(len(self.bodies()), 1)
        self.assertNotIn("too late", self.bodies()[0])

    async def test_no_answer_sends_the_plain_mail_at_once(self):
        for reply in (None, {"ok": False, "code": "unavailable"}, {"ok": False, "code": "off"}, []):
            self.nc.reply = reply
            self.smtp.sent.clear()
            with Env(**MAIL):
                await self.ctl.xs.on_voicemail(vm_event("1001"))
                self.assertEqual(await self.ctl.mailer.flush(), 1, reply)
            self.assertTrue(self.bodies()[0].rstrip().endswith("UTC"), self.bodies()[0])

    async def test_no_speech(self):
        self.nc.reply = {"ok": False, "code": "no_speech"}
        with Env(**MAIL):
            await self.ctl.xs.on_voicemail(vm_event("1001"))
            await self.ctl.mailer.flush()
        self.assertIn("No speech was recognised", self.bodies()[0])

    async def test_long_text_is_cut(self):
        text = vt.mail_text({"ok": True, "text": "ص" * 20000})
        self.assertLess(len(text.encode()), 20000)
        self.assertIn("the rest is in the phone app", text)

    async def test_retried_mail_keeps_one_text(self):
        self.nc.reply = {"ok": True, "text": "Call me"}
        with Env(**MAIL):
            await self.ctl.xs.on_voicemail(vm_event("1001"))
            self.smtp.down = True
            await self.ctl.mailer.flush()
            job = self.ctl.mailer.jobs()[0]
            self.ctl.mailer.release(job["id"], "second text")     # already tried: left alone
            self.smtp.down = False
            await self.ctl.mailer.flush(now=job["next_at"] + 1)
        self.assertEqual(self.bodies()[0].count("Call me"), 1)
        self.assertNotIn("second text", self.bodies()[0])

    async def test_text_without_a_mail(self):
        self.ctl.xs.doc = {}
        with Env(SMTP_HOST=None):
            await self.ctl.xs.on_voicemail(vm_event("1001"))
        self.assertEqual(len(self.nc.requests), 1)                # for the phone app
        self.assertEqual(self.ctl.mailer.jobs(), [])

    async def test_company_that_did_not_switch_it_on(self):
        self.vt.companies = set()
        with Env(**MAIL):
            await self.ctl.xs.on_voicemail(vm_event("1001"))
            self.assertEqual(self.nc.requests, [])
            self.assertEqual(await self.ctl.mailer.flush(), 1)    # not held

    async def test_strange_events_are_not_passed_on(self):
        for change in ({"VM-File-Path": "/etc/passwd"}, {"VM-File-Path": "/fs/vm/default/../x.wav"},
                       {"VM-UUID": "x"}, {"VM-User": "../1"}):
            self.assertIsNone(self.vt.request(dict(vm_event("1001"), **change), TID), change)


class TextGoesWithTheMessage(Base):
    async def test_deleted_in_the_app(self):
        async def messages(ext, dom, msg_id=None):
            return [{"id": VM_UUID, "read_at": None}] if msg_id else []
        self.ctl.vm_messages = messages
        self.esl.api = self.ok
        for action in ("read", "delete"):
            rep = await self.ctl.vm_update(TID, {"extension": "1001", "id": VM_UUID, "action": action})
            self.assertTrue(rep["ok"], rep)
        self.assertEqual(self.db.deleted, [(TID, [VM_UUID])])
        self.db.down = True                                       # the message is gone all the same
        self.assertTrue((await self.ctl.vm_update(TID, {"extension": "1001", "id": VM_UUID, "action": "delete"}))["ok"])

    async def ok(self, cmd):
        return "true" if cmd.startswith("user_exists") else "+OK"

    async def test_deleted_after_mailing(self):
        path = qf.Path(qf.qn.VOICEMAIL_DIR) / "default/acme.test/1099" / f"msg_{VM_UUID}.wav"
        qf.wav(path, 0.01)
        self.esl.api = self.ok
        self.nc.reply = {"ok": True, "text": "Call me"}
        with Env(SMTP_HOST="mail.example.test", QUEUE_NOTIFY_EMAIL="on"):
            await self.ctl.xs.on_voicemail(vm_event())            # the queue box asks for attach_delete
            await self.ctl.mailer.flush()
        self.assertEqual(self.db.deleted, [(TID, [VM_UUID])])
        self.assertIn("Call me", self.bodies()[0])

    async def test_reconcile(self):
        self.db.rows = {(TID, "1001"): [VM_UUID, OTHER_ID], (TID, "1002"): [OTHER_ID],
                        ("0190c3c4-0000-7000-8000-00000000ffff", "1001"): [OTHER_ID]}

        async def messages(ext, dom, msg_id=None):
            if ext == "1002":
                raise RuntimeError("box not readable")
            return [{"id": VM_UUID}]
        self.ctl.vm_messages = messages
        self.assertEqual(await self.vt.reconcile(), 1)
        self.assertEqual(self.db.deleted, [(TID, [OTHER_ID])])    # an unreadable box keeps its texts


if __name__ == "__main__":
    unittest.main()
