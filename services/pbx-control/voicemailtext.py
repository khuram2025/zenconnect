"""Voicemail to text (migration 156, ADR 0010 section 12).

When a company has switched it on (pbx_voicemail_policy.transcribe), every new message is handed to conv-intel
(zc.<tid>.insight.cmd.voicemail_transcribe), which stores the text for the phone app and returns it here for the
voicemail e-mail. The e-mail is written to the spool first and waits at most MAIL_HOLD_S for the text; without an
answer it goes out as before, so speech recognition can never lose or block a voicemail.

The text lives as long as the message: it is deleted with it, and reconcile() (daily, with the retention pass)
deletes the texts of messages that went another way, for example from the phone's voicemail menu.
"""
import asyncio
import json
import logging
import os
import re

log = logging.getLogger("pbx-control")
ENV = os.environ.get
MAIL_HOLD_S = 90          # the e-mail goes without the text after this
ANSWER_S = 85             # conv-intel's time to answer
REFRESH_S = 30
MAX_MAIL_TEXT = 6000      # characters; the mail outbox takes 32 KB
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
EXT_RE = re.compile(r"^[0-9]{3,6}$")


class Db:
    """Through featurecodes.Db's connection (zen_pbx_provisioner). It can delete texts but not read them."""

    def __init__(self, base):
        self.base = base

    @property
    def on(self):
        return self.base.on

    def companies(self):
        return self.base.run(lambda c: {r[0] for r in c.execute(
            "SELECT tenant_id::text FROM pbx_voicemail_policy WHERE transcribe").fetchall()})

    def forget(self, tid, ids):
        return self.base.run(lambda c: c.execute(
            "DELETE FROM voicemail_transcripts WHERE tenant_id = %s AND message_id = ANY(%s::uuid[])",
            (tid, list(ids))).rowcount)

    def boxes(self):
        """{(tenant, extension): [message ids]} of texts old enough that their message is surely listed."""
        out = {}
        for tid, ext, mid in self.base.run(lambda c: c.execute(
                "SELECT tenant_id::text, extension, message_id::text FROM voicemail_transcripts "
                "WHERE created_at < now() - interval '1 hour'").fetchall()):
            out.setdefault((tid, ext), []).append(mid)
        return out


def mail_text(rep):
    """What the voicemail e-mail adds for conv-intel's reply, or None."""
    if not isinstance(rep, dict):
        return None
    if rep.get("ok") and isinstance(rep.get("text"), str) and rep["text"].strip():
        text = "".join(ch if ch.isprintable() else " " for ch in rep["text"]).strip()
        if len(text) > MAX_MAIL_TEXT:
            text = text[:MAX_MAIL_TEXT].rstrip() + "… (the rest is in the phone app)"
        return f"\nThe message as text (written by software, it can contain mistakes):\n\n{text}\n"
    if rep.get("code") == "no_speech":
        return "\nNo speech was recognised in this message.\n"
    return None


class VoicemailText:
    def __init__(self, ctl, db, root, envelope):
        """root: where FreeSWITCH writes voicemail (event paths start with it); envelope(tid, type, subject, data)."""
        self.ctl, self.db, self.root, self.envelope = ctl, db, root.rstrip("/"), envelope
        self.companies = set()

    async def refresh(self):
        while True:
            if self.db.on:
                try:
                    self.companies = await asyncio.to_thread(self.db.companies)
                except Exception as ex:  # noqa: BLE001
                    log.warning("voicemail text setting not read (%s)", type(ex).__name__)
            await asyncio.sleep(REFRESH_S)

    def request(self, e, tid):
        """conv-intel's request for a leave-message event, or None when this message is not turned into text."""
        mid, ext, path = str(e.get("VM-UUID") or ""), e.get("VM-User") or "", e.get("VM-File-Path") or ""
        if tid not in self.companies or not UUID_RE.match(mid) or not EXT_RE.match(ext):
            return None
        if not path.startswith(self.root + "/") or ".." in path or not path.endswith(".wav"):
            return None
        return {"message_id": mid, "extension": ext, "path": path[len(self.root) + 1:]}

    async def transcribe(self, tid, req):
        try:
            m = await self.ctl.nc.request(
                f"zc.{tid}.insight.cmd.voicemail_transcribe",
                json.dumps(self.envelope(tid, "zc.insight.cmd.voicemail_transcribe", f"voicemail/{req['message_id']}",
                                         req)).encode(), timeout=ANSWER_S)
            rep = json.loads(m.data)
        except Exception as ex:  # noqa: BLE001  (timeout, no responders, bad JSON)
            log.warning("voicemail text: no answer (%s)", type(ex).__name__)
            return None
        if not (isinstance(rep, dict) and rep.get("ok")):
            log.info("voicemail text: %s", rep.get("code") if isinstance(rep, dict) else "bad answer")
        return rep

    async def on_message(self, e, tid, owner):
        """A caller left a message: mail it (as before) and turn it into text when the company wants that."""
        req = self.request(e, tid)
        job = self.ctl.mailer.on_voicemail(e, tid, owner, hold=MAIL_HOLD_S if req else 0)
        if not req:
            return
        rep = await self.transcribe(tid, req)
        if job:
            self.ctl.mailer.release(job["id"], mail_text(rep))

    async def forget(self, tid, *ids):
        """These messages are gone. A failure is made good by reconcile()."""
        ids = [i for i in ids if UUID_RE.match(str(i))]
        if not ids or not tid or not self.db.on:
            return
        try:
            await asyncio.to_thread(self.db.forget, tid, ids)
        except Exception as ex:  # noqa: BLE001
            log.warning("voicemail text not deleted yet (%s)", type(ex).__name__)

    async def reconcile(self):
        """Delete texts whose message is no longer in its box. Returns how many."""
        if not self.db.on:
            return 0
        n = 0
        for (tid, ext), ids in (await asyncio.to_thread(self.db.boxes)).items():
            dom = self.ctl.domain(tid)
            if not dom:
                continue
            try:
                there = {m["id"] for m in await self.ctl.vm_messages(ext, dom)}
            except Exception as ex:  # noqa: BLE001
                log.warning("voicemail text: box %s@%s not listed (%s)", ext, dom, type(ex).__name__)
                continue
            gone = [i for i in ids if i not in there]
            if gone:
                n += await asyncio.to_thread(self.db.forget, tid, gone)
        if n:
            log.info("voicemail text: deleted %d text(s) of deleted messages", n)
        return n
