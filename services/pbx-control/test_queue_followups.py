"""Unit tests for the queue follow-ups in pbx-control (ADR 0005 section 13): the callback key, call-back dialling
(agent first, then the caller), queue notification e-mail that stays off unless the appliance turns it on, and
voicemail that is deleted only after every recipient accepted the recording. Fake event socket, fake NATS and a
fake SMTP sender; synthetic numbers and example.test addresses only. No FreeSWITCH, no network, no mail.

Run: python -m unittest -v test_queue_followups   (needs nats-py, as in the Dockerfile)
"""
import asyncio
import json
import os
import smtplib
import tempfile
import unittest
from pathlib import Path

# test_queue_parity sets ZEN_DIR and QUEUE_MEDIA_DELAY_S before pbx_control is first imported.
from test_queue_parity import CALL, TID, TMP, FakeEsl, FakeJs, pin_paths, wav  # noqa: E402

import pbx_control as pc  # noqa: E402
import queuenotify as qn  # noqa: E402

CONTACT = "0f6f3b8a-5d6e-4c1a-9b2e-7d8c9e0f1a2b"
VM_UUID = "3a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"


class Esl(FakeEsl):
    async def api(self, cmd):
        if cmd.startswith("user_exists"):
            self.cmds.append(cmd)
            return "true" if cmd.split(" ")[2] in ("1001", "1002") else "false"
        return await super().api(cmd)


class FakeMsg:
    def __init__(self, data):
        self.data = data


class FakeNc:
    def __init__(self, reply):
        self.reply, self.requests = reply, []

    async def request(self, subject, body, timeout=None):
        self.requests.append((subject, json.loads(body)))
        if self.reply is None:
            raise asyncio.TimeoutError()
        return FakeMsg(json.dumps(self.reply).encode())


class Smtp:
    """Fake sender: records messages; refuse = addresses answered 550; down = raise a connection error."""

    def __init__(self):
        self.sent, self.refuse, self.down = [], set(), False

    def __call__(self, msg):
        if self.down:
            raise smtplib.SMTPServerDisconnected("down")
        if msg["To"] in self.refuse:
            raise smtplib.SMTPRecipientsRefused({msg["To"]: (550, b"no such user")})
        self.sent.append(msg)


class Env:
    def __init__(self, **kv):
        self.kv, self.old = kv, {}

    def __enter__(self):
        for k, v in self.kv.items():
            self.old[k] = os.environ.get(k)
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def __exit__(self, *a):
        for k, v in self.old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


class Base(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        pin_paths(self)
        self.tmp = Path(tempfile.mkdtemp(prefix="zc-qn-"))
        self.js = FakeJs()
        self.nc = FakeNc({"ok": True, "contact_id": CONTACT, "prompt": "cb-ok"})
        self.ctl = pc.Control(self.nc, self.js)
        self.esl = Esl()
        self.ctl.esl = self.esl
        self.ctl.tenants = {TID: "acme.test"}
        self.ctl.domain = lambda tid: "acme.test" if tid == TID else None
        self.smtp = Smtp()
        self.ctl.mailer = qn.Mailer(self.ctl, spool=self.tmp / "spool", send=self.smtp)
        # Settings files as pbx-provisioner writes them.
        self.notify_file = self.tmp / "notify.json"
        self.notify_file.write_text(json.dumps({"tenants": {TID: {
            "supervisor_emails": {"1005": "sup@example.test"},
            "voicemail": [{"queue_id": "q1", "name": "support", "display_name": "Support", "number": "8000",
                           "box": "1099", "mode": "attach_delete", "emails": ["lead@example.test"],
                           "supervisor_extensions": ["1005"]}]}}}))
        self.patch(qn, "NOTIFY_FILE", self.notify_file)
        self.patch(qn, "FS_VOICEMAIL_DIR", "/fs/vm")
        self.patch(qn, "VOICEMAIL_DIR", str(self.tmp / "vm"))
        pc.STATE["esl"] = True

    def patch(self, mod, name, value):
        old = getattr(mod, name)
        setattr(mod, name, value)
        self.addCleanup(setattr, mod, name, old)

    def results(self):
        return [d["data"] for s, d in self.js.events if s.endswith(".call.callback_result")]

    async def settle(self):
        for _ in range(10):
            await asyncio.sleep(0)


class CallbackKey(Base):
    async def test_key_requests_callback_confirms_and_hangs_up(self):
        wav(Path(TMP) / "queue" / "prompts" / TID / "en" / "cb-ok.wav", 0.01)
        await self.ctl.queue_media(TID, CALL, {"media": {"recording": "opt_out", "opt_out_digit": "3",
                                                         "callback_digit": "2", "callback_prompt": "cb-ok"}})
        await self.ctl.on_queue_dtmf(CALL, "2")
        subj, env = self.nc.requests[0]
        self.assertEqual(subj, f"zc.{TID}.queue.cmd.callback")
        self.assertEqual(env["type"], "zc.queue.cmd.callback")
        self.assertEqual(env["data"], {"call_id": CALL})
        self.assertTrue(any("uuid_broadcast" in c and "cb-ok.wav" in c for c in self.esl.cmds))
        self.assertIn(f"uuid_kill {CALL} NORMAL_CLEARING", self.esl.cmds)
        self.assertNotIn(CALL, self.ctl.qmedia)  # queue prompts stopped
        # The opt-out key still works on its own key, not the callback key.
        self.assertEqual(self.esl.vars[CALL].get("zc_rec_optout"), None)

    async def test_refused_callback_keeps_caller_waiting(self):
        self.nc.reply = {"ok": False, "code": "no_number"}
        await self.ctl.queue_media(TID, CALL, {"media": {"recording": "policy", "callback_digit": "2"}})
        await self.ctl.on_queue_dtmf(CALL, "2")
        self.assertFalse(any(c.startswith("uuid_kill") for c in self.esl.cmds))
        self.assertIn(CALL, self.ctl.qmedia)

    async def test_same_key_as_opt_out_is_ignored(self):
        await self.ctl.queue_media(TID, CALL, {"media": {"recording": "opt_out", "opt_out_digit": "2",
                                                         "callback_digit": "2"}})
        await self.ctl.on_queue_dtmf(CALL, "2")
        self.assertEqual(self.nc.requests, [])
        self.assertEqual(self.esl.vars[CALL].get("zc_rec_optout"), "true")


class UserBridge(Base):
    async def test_pickup_uses_the_answering_phone_on_the_original_call_only(self):
        for reverse in (False, True):
            for valid in (True, False):
                original = self.ctl.calls[CALL] = pc.Call(TID, "internal")
                picker = self.ctl.calls["picker"] = pc.Call(TID, "internal")
                original.add_ext("1003")
                picker.add_ext("1000")
                picker.started = True
                await self.ctl.on_event({"Event-Name": "CHANNEL_EXECUTE", "Unique-ID": "picker",
                    "Application": "pickup", "variable_zen_route": "directed_pickup",
                    "variable_zc_caller_ext": "1000" if valid else "1009"})
                self.assertIsNone(original.answered_by)
                a, b = ("picker", CALL) if reverse else (CALL, "picker")
                await self.ctl.on_event({"Event-Name": "CHANNEL_BRIDGE", "Unique-ID": a,
                    "Bridge-A-Unique-ID": a, "Bridge-B-Unique-ID": b,
                    "Other-Leg-Destination-Number": "*20*1004", "Event-Date-Timestamp": "1796811000000000"})
                await self.settle()
                self.assertEqual(original.answered_by, "1000" if valid else None)
                self.assertIsNone(picker.answered_by)
                self.assertEqual(original.extensions, ["1003", "1000"] if valid else ["1003"])

    async def test_pickup_never_assigns_another_tenants_phone(self):
        original = self.ctl.calls[CALL] = pc.Call(TID, "inbound")
        picker = self.ctl.calls["picker"] = pc.Call("other", "internal")
        picker.pickup_extension = "1000"
        await self.ctl.on_event({"Event-Name": "CHANNEL_BRIDGE", "Unique-ID": CALL,
            "Bridge-A-Unique-ID": CALL, "Bridge-B-Unique-ID": "picker",
            "Other-Leg-Destination-Number": "1000"})
        self.assertIsNone(original.answered_by)
        self.assertEqual(original.extensions, [])


    async def test_ivr_answer_and_first_user_bridge_are_separate(self):
        call = pc.Call(TID, "internal")
        call.started = call.answered = call.app_answered = True
        call.add_ext("1003")
        self.ctl.calls[CALL] = call
        for ext in ("1004", "1005"):
            await self.ctl.on_event({"Event-Name": "CHANNEL_BRIDGE", "Unique-ID": CALL,
                "Bridge-A-Unique-ID": CALL, "Bridge-B-Unique-ID": "leg-" + ext,
                "Other-Leg-Destination-Number": ext, "Event-Date-Timestamp": "1796811000000000"})
        self.assertIsNone(call.answered_by)
        await self.ctl.on_a_leg({"Unique-ID": CALL, "Hangup-Cause": "NORMAL_CLEARING"},
                                "CHANNEL_HANGUP_COMPLETE", CALL, call)
        ended, = [d["data"] for s, d in self.js.events if s.endswith(".call.ended")]
        self.assertEqual(ended["bridge_extension"], "1004")
        self.assertEqual(ended["bridge_at"], pc.ts("1796811000000000"))
        self.assertEqual(ended["extensions"], ["1003", "1004", "1005"])


class CallbackDial(Base):
    def cmd(self, **kw):
        req = {"contact_id": CONTACT, "queue_id": "6c0c1e0e-1b8a-4b4a-9b8b-1b7d6a4c2f99", "attempt": 4,
               "target": {"type": "extension", "value": "1001"}, "number": "1099", "ring_timeout_seconds": 30,
               "caller_id_name": "[support] Callback +15550100\"; evil"}
        req.update(kw)
        return req

    async def test_agent_then_caller_then_connected(self):
        rep = await self.ctl.callback(TID, self.cmd())
        self.assertTrue(rep["ok"])
        leg = rep["call_id"]
        orig = self.esl.sent("bgapi originate")[0]
        self.assertIn("user/1001@acme.test 1099 XML acme.test", orig)
        self.assertIn(f"zc_callback_contact={CONTACT}", orig)
        self.assertIn("origination_caller_id_name='[support] Callback +15550100 evil'", orig)
        # A retried command does not ring twice.
        self.assertEqual((await self.ctl.callback(TID, self.cmd()))["call_id"], leg)
        self.assertEqual(len(self.esl.sent("bgapi originate")), 1)
        self.esl.jobs[leg].set_result("+OK " + leg)
        await self.settle()
        await self.ctl.on_event({"Event-Name": "CHANNEL_BRIDGE", "Unique-ID": leg, "Bridge-A-Unique-ID": leg,
                                 "Bridge-B-Unique-ID": "b-leg"})
        await self.settle()
        out = [r["outcome"] for r in self.results()]
        self.assertEqual(out, ["agent_answered", "customer_answered"])
        self.assertEqual(self.results()[0]["attempt"], 4)
        self.assertEqual(self.results()[0]["call_id"], leg)
        self.assertNotIn("+15550100", json.dumps(self.results()))  # events carry no numbers

    async def test_caller_busy_after_agent_answered(self):
        leg = (await self.ctl.callback(TID, self.cmd()))["call_id"]
        self.esl.jobs[leg].set_result("+OK")
        await self.settle()
        await self.ctl.on_event({"Event-Name": "CHANNEL_HANGUP_COMPLETE", "Unique-ID": leg,
                                 "variable_last_bridge_hangup_cause": "USER_BUSY"})
        await self.settle()
        self.assertEqual([r["outcome"] for r in self.results()], ["agent_answered", "customer_busy"])
        self.assertNotIn(leg, self.ctl.callbacks)

    async def test_agent_does_not_answer(self):
        leg = (await self.ctl.callback(TID, self.cmd()))["call_id"]
        self.esl.jobs[leg].set_result("-ERR NO_ANSWER")
        await self.settle()
        r = self.results()
        self.assertEqual((r[0]["outcome"], r[0]["cause"]), ("agent_no_answer", "no_answer"))

    async def test_cancel_by_contact(self):
        leg = (await self.ctl.callback(TID, self.cmd()))["call_id"]
        rep = await self.ctl.cancel_bridge(TID, {"contact_id": CONTACT, "attempt": 4})
        self.assertEqual(rep, {"ok": True, "cancelled": 1})
        self.assertIn(f"uuid_kill {leg} ORIGINATOR_CANCEL", self.esl.cmds)
        self.esl.jobs[leg].set_result("-ERR ORIGINATOR_CANCEL")
        await self.settle()
        self.assertEqual(self.results(), [])  # withdrawn: nothing to report

    async def test_refusals(self):
        self.assertEqual((await self.ctl.callback(TID, self.cmd(number="+447700900123")))["code"], "no_route")
        self.assertEqual((await self.ctl.callback(TID, self.cmd(number="12ab")))["code"], "invalid")
        self.assertEqual((await self.ctl.callback(TID, self.cmd(attempt=0)))["code"], "invalid")
        self.assertEqual(self.esl.sent("bgapi originate"), [])


def note(kind="lost_call", **kw):
    n = {"kind": kind, "queue_name": "support", "queue_display_name": "Support", "queue_number": "8000",
         "channel": "voice", "caller_number": "+15550100", "caller_name": "Ann\r\nBcc: x@evil.test",
         "wait_seconds": 42.4, "at": "2026-12-09T10:00:00Z", "emails": ["Lead@Example.test", "bad address"],
         "supervisor_extensions": ["1005", "1006"]}
    n.update(kw)
    return {"contact_id": CONTACT, "queue_id": "q1", "notification": n}


class QueueNotify(Base):
    async def test_off_unless_configured(self):
        for env in ({"SMTP_HOST": None, "QUEUE_NOTIFY_EMAIL": "on"}, {"SMTP_HOST": "mail.example.test",
                                                                      "QUEUE_NOTIFY_EMAIL": None}):
            with Env(**env):
                self.assertEqual(self.ctl.mailer.queue_notify(TID, note()), {"ok": True, "email": "off"})
        self.assertEqual(self.ctl.mailer.jobs(), [])

    async def test_lost_call_mail_to_queue_and_supervisors(self):
        with Env(SMTP_HOST="mail.example.test", QUEUE_NOTIFY_EMAIL="on"):
            self.assertEqual(self.ctl.mailer.queue_notify(TID, note()), {"ok": True, "queued": 2})
            self.assertEqual(await self.ctl.mailer.flush(), 1)
        to = sorted(m["To"] for m in self.smtp.sent)
        self.assertEqual(to, ["lead@example.test", "sup@example.test"])
        m = self.smtp.sent[0]
        self.assertEqual(m["Subject"], "Missed queue call: Support (8000) from AnnBcc: x@evil.test +15550100")
        self.assertIsNone(m["Bcc"])
        self.assertIn("Waited: 42 s", m.get_content())
        self.assertEqual(list((self.tmp / "spool").glob("*.json")), [])

    async def test_bad_kind(self):
        self.assertEqual(self.ctl.mailer.queue_notify(TID, note(kind="x"))["code"], "invalid")

    async def test_retry_when_server_down(self):
        with Env(SMTP_HOST="mail.example.test", QUEUE_NOTIFY_EMAIL="on"):
            self.ctl.mailer.queue_notify(TID, note("callback_failed", attempts=3, cause="customer_busy"))
            self.smtp.down = True
            self.assertEqual(await self.ctl.mailer.flush(), 0)
            job = self.ctl.mailer.jobs()[0]
            self.assertEqual(job["tries"], 1)
            self.assertEqual(oct((self.tmp / "spool" / f"{job['id']}.json").stat().st_mode & 0o777), "0o600")
            self.assertEqual(await self.ctl.mailer.flush(), 0)  # not due yet
            self.smtp.down = False
            self.assertEqual(await self.ctl.mailer.flush(now=job["next_at"] + 1), 1)
        self.assertIn("Callback failed", self.smtp.sent[0]["Subject"])


def vm_event(box="1099"):
    return {"Event-Name": "CUSTOM", "Event-Subclass": "vm::maintenance", "VM-Action": "leave-message",
            "VM-Domain": "acme.test", "VM-User": box, "VM-UUID": VM_UUID,
            "VM-File-Path": f"/fs/vm/default/acme.test/{box}/msg_{VM_UUID}.wav",
            "VM-Caller-ID-Number": "+15550100", "VM-Caller-ID-Name": "Ann", "VM-Message-Len": "12"}


class Voicemail(Base):
    def recording(self, box="1099"):
        p = Path(qn.VOICEMAIL_DIR) / "default" / "acme.test" / box / f"msg_{VM_UUID}.wav"
        wav(p, 0.01)
        return p

    def deletes(self):
        return self.esl.sent("vm_delete")

    async def test_deleted_only_after_every_recipient_accepted(self):
        self.recording()
        owner = {"voicemail_email": "attach_delete", "email": "owner@example.test"}
        with Env(SMTP_HOST="mail.example.test", QUEUE_NOTIFY_EMAIL="on"):
            job = self.ctl.mailer.on_voicemail(vm_event(), TID, owner)
            self.assertEqual(job["to"], ["owner@example.test", "lead@example.test", "sup@example.test"])
            self.smtp.refuse = set()
            self.smtp.down = True
            await self.ctl.mailer.flush()
            self.assertEqual(self.deletes(), [])  # nothing accepted yet
            self.smtp.down = False
            await self.ctl.mailer.flush(now=self.ctl.mailer.jobs()[0]["next_at"] + 1)
        self.assertEqual(len(self.smtp.sent), 3)
        self.assertTrue(all(m.get_content_type() == "multipart/mixed" for m in self.smtp.sent))
        self.assertEqual(self.deletes(), [f"vm_delete 1099@acme.test {VM_UUID}"])

    async def test_kept_when_a_recipient_is_refused(self):
        self.recording()
        with Env(SMTP_HOST="mail.example.test", QUEUE_NOTIFY_EMAIL="on"):
            self.ctl.mailer.on_voicemail(vm_event(), TID, None)
            self.smtp.refuse = {"sup@example.test"}
            self.assertEqual(await self.ctl.mailer.flush(), 1)
        self.assertEqual([m["To"] for m in self.smtp.sent], ["lead@example.test"])
        self.assertEqual(self.deletes(), [])

    async def test_kept_when_the_recording_could_not_be_attached(self):
        with Env(SMTP_HOST="mail.example.test", QUEUE_NOTIFY_EMAIL="on"):  # no recording file
            self.ctl.mailer.on_voicemail(vm_event(), TID, None)
            await self.ctl.mailer.flush()
        self.assertEqual(len(self.smtp.sent), 2)
        self.assertEqual(self.deletes(), [])

    async def test_kept_when_one_setting_only_attaches(self):
        self.recording()
        owner = {"voicemail_email": "attach", "email": "owner@example.test"}
        with Env(SMTP_HOST="mail.example.test", QUEUE_NOTIFY_EMAIL="on"):
            job = self.ctl.mailer.on_voicemail(vm_event(), TID, owner)
            self.assertNotIn("delete", job)
            await self.ctl.mailer.flush()
        self.assertEqual(self.deletes(), [])

    async def test_queue_mail_off_keeps_owner_mail(self):
        self.recording()
        owner = {"voicemail_email": "attach_delete", "email": "owner@example.test"}
        with Env(SMTP_HOST="mail.example.test", QUEUE_NOTIFY_EMAIL=None):
            job = self.ctl.mailer.on_voicemail(vm_event(), TID, owner)
            self.assertEqual(job["to"], ["owner@example.test"])
            await self.ctl.mailer.flush()
        self.assertEqual(self.deletes(), [f"vm_delete 1099@acme.test {VM_UUID}"])
        with Env(SMTP_HOST=None, QUEUE_NOTIFY_EMAIL="on"):
            self.assertIsNone(self.ctl.mailer.on_voicemail(vm_event(), TID, owner))

    async def test_other_boxes_are_not_queue_mail(self):
        with Env(SMTP_HOST="mail.example.test", QUEUE_NOTIFY_EMAIL="on"):
            self.assertIsNone(self.ctl.mailer.on_voicemail(vm_event("1001"), TID, None))

    async def test_event_from_freeswitch_goes_through_extstatus(self):
        self.recording()
        self.ctl.xs.doc = {"1": {"domain": "acme.test", "extension": "1099", "voicemail_email": "notify",
                                 "email": "owner@example.test"}}
        with Env(SMTP_HOST="mail.example.test", QUEUE_NOTIFY_EMAIL="on"):
            await self.ctl.xs.on_voicemail(vm_event())
        jobs = self.ctl.mailer.jobs()
        self.assertEqual(len(jobs), 1)
        self.assertEqual(jobs[0]["to"][0], "owner@example.test")
        self.assertNotIn("delete", jobs[0])


if __name__ == "__main__":
    unittest.main()
