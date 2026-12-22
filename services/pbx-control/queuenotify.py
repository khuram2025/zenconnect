"""E-mail notifications for ACD queues and voicemail (ADR 0005 section 13, migration 052).

Off unless the appliance turns it on: SMTP_HOST must be set AND QUEUE_NOTIFY_EMAIL=on (1, true, yes). Without
both, call.cmd.queue_notify answers {"ok": true, "email": "off"} and queue voicemail is not mailed; extension
voicemail e-mail (voicemail_email on a user, 023) keeps needing SMTP_HOST only, as before.

What is mailed:
  - call.cmd.queue_notify from the ACD: lost_call, sla_breach, callback_completed, callback_failed, to the queue's
    notify_emails and the e-mail of the user linked to each supervisor extension (queue/notify.json, written by
    pbx-provisioner);
  - voicemail left in a box that is a queue's overflow voicemail with notify_voicemail notify | attach |
    attach_delete, merged with the box owner's own voicemail_email setting into ONE delivery.

Delivery is durable: every mail is a job file in the spool (NOTIFY_SPOOL_DIR, default <ZEN_DIR>/notify-spool, files
0600) sent one recipient at a time and retried with backoff (1 min doubling to 1 h) for 24 h. A voicemail is deleted
from its box only when the delivery asked for it (attach_delete everywhere it applies), the recording was actually
attached, and EVERY recipient's server accepted the message. Anything else (no attachment, a refused address,
giving up) keeps the voicemail.
"""
import asyncio
from collections import OrderedDict
import json
import logging
import os
import re
import smtplib
import ssl
import time
import uuid
from datetime import datetime, timezone
from email.message import EmailMessage
from pathlib import Path

log = logging.getLogger("pbx-control")
ENV = os.environ.get
ZEN = Path(ENV("ZEN_DIR", "/zen"))
NOTIFY_FILE = ZEN / "queue" / "notify.json"
FS_VOICEMAIL_DIR = ENV("FS_VOICEMAIL_DIR", "/var/lib/freeswitch/storage/voicemail")
VOICEMAIL_DIR = ENV("VOICEMAIL_DIR", "/voicemail")
MAX_ATTACH = 20 * 1024 * 1024
RETRY_FIRST, RETRY_MAX, GIVE_UP = 60, 3600, 24 * 3600
EMAIL_RE = re.compile(r"^[a-z0-9.!#$%&'*+/=?^_{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")
EXT_RE = re.compile(r"^[0-9]{2,8}$")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
KINDS = ("lost_call", "sla_breach", "callback_completed", "callback_failed")
MODES = ("notify", "attach", "attach_delete")


def missed_email_on():
    return bool((ENV("SMTP_HOST") or "").strip()) and (ENV("MISSED_CALL_EMAIL") or "").lower() in ("1", "true", "on", "yes")


def queue_email_on():
    return bool(ENV("SMTP_HOST")) and (ENV("QUEUE_NOTIFY_EMAIL") or "").strip().lower() in ("1", "true", "on", "yes")


def clean(v, n=80):
    """Untrusted text (caller ID name, queue names) for a mail header or body: printable, one line, short."""
    s = "".join(ch for ch in str(v or "") if ch.isprintable())
    return s.strip()[:n]


def send_mail(msg):
    host, port = ENV("SMTP_HOST"), int(ENV("SMTP_PORT") or 0)
    mode = (ENV("SMTP_TLS") or "starttls").lower()
    if mode == "tls":
        s = smtplib.SMTP_SSL(host, port or 465, timeout=20, context=ssl.create_default_context())
    else:
        s = smtplib.SMTP(host, port or (25 if mode == "none" else 587), timeout=20)
    try:
        if mode == "starttls":
            s.starttls(context=ssl.create_default_context())
        if ENV("SMTP_USER"):
            s.login(ENV("SMTP_USER"), ENV("SMTP_PASSWORD") or "")
        s.send_message(msg)
    finally:
        try:
            s.quit()
        except Exception:  # noqa: BLE001
            pass


def permanent(ex):
    """A 5xx answer for the recipient or the message: retrying the same mail will not help."""
    if isinstance(ex, smtplib.SMTPRecipientsRefused):
        return all(500 <= code < 600 for code, _ in ex.recipients.values())
    if isinstance(ex, smtplib.SMTPResponseException):
        return 500 <= ex.smtp_code < 600 and ex.smtp_code != 530  # 530: auth needed (a setup problem, retry)
    return False


class Mailer:
    """Durable mail jobs: one JSON file per delivery in the spool, sent by run()."""

    def __init__(self, ctl, spool=None, send=None):
        self.ctl = ctl
        self.spool = Path(spool or ENV("NOTIFY_SPOOL_DIR") or ZEN / "notify-spool")
        self.send = send or send_mail
        self.policies = {}
        self._missed = OrderedDict()
        self.wake = None
        self._notify_doc, self._notify_mtime = {}, None

    # --- jobs ---------------------------------------------------------------------------------------------------
    async def refresh_policies(self):
        db = getattr(getattr(self.ctl, "fc", None), "db", None)
        if not db or not db.on:
            return
        def read(conn):
            return dict(conn.execute("SELECT tenant_id::text,flags FROM zc_mail_policy").fetchall())
        while True:
            try:
                self.policies = await asyncio.to_thread(db.run, read)
            except Exception as exc:
                log.warning("Cannot refresh company notification flags (%s)", type(exc).__name__)
            await asyncio.sleep(5)

    def allowed(self, tid, kind):
        if tid in self.policies:
            return self.policies[tid].get(kind) is True
        if kind == "missed_call":
            return missed_email_on()
        if kind == "voicemail":
            return bool(ENV("SMTP_HOST"))
        return queue_email_on()

    def submit(self, job, to):
        # Stable across restarts and retries. Only the web service can access the SMTP password.
        tid = job["tenant"]
        key = str(uuid.uuid5(uuid.UUID(job["id"]), to))
        payload = {"to": to, "subject": job["subject"], "body": job["body"],
                   "owner": job.get("owner"), "ext": job.get("ext")}
        if job.get("attach"):
            payload["path"] = str(Path(job["attach"]["local"]).relative_to(VOICEMAIL_DIR))
        def enqueue(conn):
            conn.execute("INSERT INTO zc_mail_outbox(tenant_id,id,kind,payload) VALUES(%s,%s,%s,%s::jsonb) "
                         "ON CONFLICT (tenant_id,id) DO NOTHING", (tid, key, job["kind"], json.dumps(payload)))
            return conn.execute("SELECT status FROM zc_mail_outbox WHERE tenant_id=%s AND id=%s", (tid,key)).fetchone()[0]
        return self.ctl.fc.db.run(enqueue)

    async def emergency(self, tid, call_id, ext, number):
        """Tell the company's alert address that someone dialled an emergency number, when it asked for that."""
        if self.policies.get(tid, {}).get("emergency") is not True:
            return
        def enqueue(conn):
            conn.execute("INSERT INTO zc_mail_outbox(tenant_id,id,kind,payload) VALUES(%s,%s,'emergency',%s::jsonb) "
                         "ON CONFLICT (tenant_id,id) DO NOTHING",
                         (tid, str(uuid.uuid5(uuid.UUID(call_id), "emergency")), json.dumps({"ext": ext, "number": number})))
        await asyncio.to_thread(self.ctl.fc.db.run, enqueue)

    def add(self, job, hold=0):
        """Store a job: {kind, to: [..], subject, body, attach?: {local, filename}, delete?: {box, domain, uuid}}.
        hold: seconds it may wait for release(), after which it is sent as it is."""
        job = dict(job, company_relay=job.get("tenant") in self.policies, id=str(uuid.uuid4()), created=time.time(),
                   next_at=time.time() + hold if hold else 0, tries=0, sent=[], refused=[])
        self.spool.mkdir(parents=True, exist_ok=True)
        tmp = self.spool / f".{job['id']}.tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(job, f)
        os.replace(tmp, self.spool / f"{job['id']}.json")
        if self.wake:
            self.wake.set()
        return job["id"]

    def release(self, jid, more=None):
        """Send a held job now, with `more` at the end of its text. Nothing when it has already gone out."""
        try:
            job = json.loads((self.spool / f"{jid}.json").read_text())
        except (OSError, ValueError):
            return
        if job["tries"] or job["sent"] or job["refused"]:
            return  # on its way: every recipient gets the same mail
        job["body"] += more or ""
        job["next_at"] = 0
        self._save(job)
        if self.wake:
            self.wake.set()

    def _save(self, job):
        p = self.spool / f"{job['id']}.json"
        tmp = self.spool / f".{job['id']}.tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(job, f)
        os.replace(tmp, p)

    def _done(self, job):
        try:
            (self.spool / f"{job['id']}.json").unlink()
        except OSError:
            pass

    def jobs(self):
        out = []
        for p in sorted(self.spool.glob("*.json")):
            try:
                out.append(json.loads(p.read_text()))
            except (OSError, ValueError):
                log.warning("unreadable notification job %s skipped", p.name)
        return out

    async def run(self):
        self.wake = asyncio.Event()
        while True:
            try:
                await self.flush()
            except Exception as ex:  # noqa: BLE001
                log.error("notification spool: %s", ex)
            try:
                await asyncio.wait_for(self.wake.wait(), timeout=30)
            except asyncio.TimeoutError:
                pass
            self.wake.clear()

    async def flush(self, now=None):
        """Send every job that is due. Returns the number of jobs finished."""
        n = 0
        for job in self.jobs():
            t = now if now is not None else time.time()
            if job.get("next_at", 0) > t:
                continue
            if await self.deliver(job, t):
                n += 1
        return n

    def message(self, job, to):
        msg = EmailMessage()
        msg["From"] = ENV("SMTP_FROM") or job.get("from") or "pbx@localhost"
        msg["To"] = to
        msg["Subject"] = clean(job["subject"], 200)
        msg["Auto-Submitted"] = "auto-generated"
        msg.set_content(job["body"])
        attached = False
        a = job.get("attach")
        if a:
            try:
                data = Path(a["local"]).read_bytes()
                if len(data) <= MAX_ATTACH:
                    msg.add_attachment(data, maintype="audio", subtype="wav", filename=a["filename"])
                    attached = True
                else:
                    log.warning("%s: recording over %d MB, sent without it", job["kind"], MAX_ATTACH // 2**20)
            except OSError as ex:
                log.warning("%s: recording not readable, sent without it: %s", job["kind"], type(ex).__name__)
        return msg, attached

    async def deliver(self, job, now):
        """Try the recipients not yet done. True when the job is finished (sent, refused or given up)."""
        loop = asyncio.get_running_loop()
        if job["kind"] == "missed_call":
            if (not job.get("company_relay") and not self.allowed(job["tenant"], "missed_call")) or now - job["created"] >= GIVE_UP:
                self._done(job)
                return True
            try:
                current = self.missed_owner(job["tenant"], job["sid"], job["ext"])
            except (OSError, ValueError, KeyError):
                return False  # retry when the policy is available
            if current != (job["owner"], job["to"][0]):
                self._done(job)
                return True
        transient = False
        for to in job["to"]:
            if to in job["sent"] or to in job["refused"]:
                continue
            if job.get("company_relay"):
                if now - job["created"] >= GIVE_UP:
                    job["refused"].append(to)
                    continue
                try:
                    status = await asyncio.to_thread(self.submit, job, to)
                except Exception as exc:
                    log.warning("Company mail pending (%s)", type(exc).__name__)
                    status = "pending"
                if status == "accepted":
                    job["sent"].append(to)
                elif status in ("cancelled", "failed"):
                    job["refused"].append(to)
                else:
                    transient = True
                continue
            msg, attached = self.message(job, to)
            if job.get("attach") and not attached:
                job["unattached"] = True
            try:
                await loop.run_in_executor(None, self.send, msg)
                job["sent"].append(to)
            except Exception as ex:  # noqa: BLE001
                if permanent(ex):
                    job["refused"].append(to)
                    log.error("%s: a recipient was refused (%s)", job["kind"], type(ex).__name__)
                else:
                    transient = True
                    log.warning("%s: mail not sent yet (%s), will retry", job["kind"], type(ex).__name__)
                    break  # the server is not taking mail now: keep the order, retry later
        if transient:
            job["tries"] += 1
            if now - job["created"] >= GIVE_UP:
                log.error("%s: gave up after 24 h; %d of %d recipients done%s", job["kind"], len(job["sent"]),
                          len(job["to"]), "; the voicemail is kept" if job.get("delete") else "")
                self._done(job)
                return True
            if job.get("company_relay"):
                job["next_at"] = now + 15
                self._save(job)
                return False
            job["next_at"] = now + min(RETRY_FIRST * 2 ** (job["tries"] - 1), RETRY_MAX)
            self._save(job)
            return False
        d = job.get("delete")
        if d and not job["refused"] and not job.get("unattached") and len(job["sent"]) == len(job["to"]):
            out = await self.ctl.esl.api(f"vm_delete {d['box']}@{d['domain']} {d['uuid']}")
            log.info("voicemail %s@%s deleted after every recipient accepted it: %s", d["box"], d["domain"], out[:40])
            if out.startswith("+OK"):
                await self.ctl.vmtext.forget(job.get("tenant"), d["uuid"])
        elif d:
            log.info("voicemail %s@%s kept (not every recipient accepted the recording)", d["box"], d["domain"])
        log.info("%s mailed to %d of %d recipients", job["kind"], len(job["sent"]), len(job["to"]))
        self._done(job)
        return True

    # --- settings from pbx-provisioner -------------------------------------------------------------------------
    def notify_doc(self):
        try:
            m = NOTIFY_FILE.stat().st_mtime
            if m != self._notify_mtime:
                self._notify_doc, self._notify_mtime = json.loads(NOTIFY_FILE.read_text()), m
        except (OSError, ValueError):
            self._notify_doc, self._notify_mtime = {}, None
        return self._notify_doc

    def tenant_doc(self, tid):
        t = (self.notify_doc().get("tenants") or {}).get(tid)
        return t if isinstance(t, dict) else {}

    def recipients(self, tid, emails, sup_exts):
        """Valid, de-duplicated addresses: the queue's own plus the supervisors' linked users'."""
        sup_mail = self.tenant_doc(tid).get("supervisor_emails") or {}
        out = []
        for m in list(emails or []) + [sup_mail.get(x) for x in (sup_exts or []) if EXT_RE.match(str(x))]:
            m = str(m or "").strip().lower()
            if EMAIL_RE.match(m) and len(m) <= 254 and m not in out:
                out.append(m)
        return out[:40]

    def missed_owner(self, tid, sid, ext):
        # Read the provisioned policy again on retry, even after a worker restart.
        data = json.loads((ZEN / "ext-status.json").read_text())
        x = data["extensions"].get(sid, {})
        addr = str(x.get("email") or "").strip().lower()
        if (x.get("tenant_id") == tid and x.get("extension") == ext and x.get("user_id")
                and x.get("missed_call_email") is True and len(addr) <= 254
                and EMAIL_RE.fullmatch(addr) and not addr.endswith((".invalid", "@invalid"))):
            return x["user_id"], addr
        return None

    def missed_call(self, call, event, data):
        """One alert for an unbridged extension A-leg. Exclude individual queue offers."""
        if not self.allowed(call.tid, "missed_call") or call.direction not in ("internal", "inbound") or call.answered_by:
            return

        def v(key):
            return event.get("variable_" + key) or ""

        sid, ext, cid = v("zc_xsid"), v("dialed_extension"), data.get("call_id") or ""
        if (not UUID_RE.fullmatch(cid) or cid in self._missed or not sid.isdigit()
                or not EXT_RE.fullmatch(ext) or v("zc_tenant_id") != call.tid
                or v("bridge_uuid") or v("last_bridge_to") or v("bridge_epoch") not in ("", "0")
                or v("originate_disposition") == "SUCCESS" or v("zc_queue_id")
                or v("zen_route").startswith("forward_") or data.get("caller_id_number") == ext):
            return
        if (v("zc_xcase") not in ("busy", "no_answer", "offline")
                and data.get("hangup_cause") not in ("ORIGINATOR_CANCEL", "NO_ANSWER", "NO_USER_RESPONSE",
                    "USER_BUSY", "ALLOTTED_TIMEOUT", "SUBSCRIBER_ABSENT", "CALL_REJECTED")):
            return
        owner = self.missed_owner(call.tid, sid, ext)
        if not owner:
            return
        uid, addr = owner
        number = str(data.get("caller_id_number") or "")
        if (not re.fullmatch(r"[+]?[0-9]{2,20}", number) or v("privacy_hide_number").lower() == "true"
                or "id" in v("sip_h_Privacy").lower() or event.get("Caller-Privacy-Hide-Number") == "true"):
            number = "Private or unavailable"
        self.add({"kind": "missed_call", "tenant": call.tid, "sid": sid, "owner": uid, "ext": ext,
                  "to": [addr], "subject": f"Missed call on extension {ext}",
                  "body": f"Extension: {ext}\nFrom: {number}\nEnded: {clean(data.get('ended_at'))}\n"})
        self._missed[cid] = True
        if len(self._missed) > 4096:
            self._missed.popitem(last=False)

    # --- call.cmd.queue_notify -----------------------------------------------------------------------------------
    def queue_notify(self, tid, req):
        n = req.get("notification")
        if not isinstance(n, dict) or n.get("kind") not in KINDS:
            return {"ok": False, "code": "invalid", "message": "notification.kind must be one of " + ", ".join(KINDS)}
        if not self.allowed(tid, "queue"):
            return {"ok": True, "email": "off"}
        to = self.recipients(tid, n.get("emails"), n.get("supervisor_extensions"))
        if not to:
            return {"ok": True, "queued": 0}
        q = clean(n.get("queue_display_name") or n.get("queue_name"))
        num = clean(n.get("queue_number"), 10)
        qlabel = f"{q} ({num})" if num else q
        caller = clean(n.get("caller_number"), 32) or "unknown number"
        name = clean(n.get("caller_name"), 60)
        who = f"{name} {caller}" if name and name != caller else caller
        wait = int(float(n.get("wait_seconds") or 0))
        at = clean(n.get("at"), 40) or datetime.now(timezone.utc).isoformat(timespec="seconds")
        kind = n["kind"]
        if kind == "lost_call":
            subject = f"Missed queue call: {qlabel} from {who}"
            body = f"A caller hung up while waiting in {qlabel}.\n\nCaller: {who}\nWaited: {wait} s\nTime: {at}\n"
        elif kind == "sla_breach":
            sla = int(n.get("sla_seconds") or 0)
            subject = f"Service level missed: {qlabel}"
            body = (f"A {clean(n.get('channel'), 12) or 'voice'} contact in {qlabel} has waited longer than the "
                    f"{sla} s service level.\n\nCaller: {who}\nWaiting: {wait} s\nTime: {at}\n")
        elif kind == "callback_completed":
            subject = f"Callback completed: {qlabel} to {who}"
            body = (f"The callback requested in {qlabel} reached the caller.\n\nCaller: {who}\n"
                    f"Agent extension: {clean(n.get('agent_extension'), 10) or '-'}\n"
                    f"Tries: {int(n.get('attempts') or 1)}\nTime: {at}\n")
        else:
            subject = f"Callback failed: {qlabel} to {who}"
            body = (f"The callback requested in {qlabel} could not reach the caller.\n\nCaller: {who}\n"
                    f"Tries: {int(n.get('attempts') or 0)}\nLast result: {clean(n.get('cause'), 40) or '-'}\n"
                    f"Time: {at}\n\nPlease call the customer back by hand.\n")
        self.add({"kind": kind, "tenant": tid, "to": to, "subject": subject, "body": body})
        return {"ok": True, "queued": len(to)}

    # --- voicemail ---------------------------------------------------------------------------------------------
    def voicemail_job(self, e, tid, owner):
        """One delivery for a leave-message event: the box owner's own setting (owner = ext-status entry or None)
        merged with every queue that sends callers to this box. None when nobody is to be mailed."""
        dom, box = e.get("VM-Domain") or "", e.get("VM-User") or ""
        if not EXT_RE.match(box):
            return None
        modes, to, labels = [], [], []
        if owner and owner.get("voicemail_email") in MODES and owner.get("email") and self.allowed(tid, "voicemail"):
            m = str(owner["email"]).strip().lower()
            if EMAIL_RE.match(m):
                modes.append(owner["voicemail_email"])
                to.append(m)
        if tid and self.allowed(tid, "queue") and self.allowed(tid, "voicemail"):
            for q in self.tenant_doc(tid).get("voicemail") or []:
                if q.get("box") != box or q.get("mode") not in MODES:
                    continue
                rcpt = self.recipients(tid, q.get("emails"), q.get("supervisor_extensions"))
                if not rcpt:
                    continue
                modes.append(q["mode"])
                labels.append(clean(q.get("display_name") or q.get("name")))
                to += [r for r in rcpt if r not in to]
        if not to:
            return None
        path = e.get("VM-File-Path") or ""
        local = None
        if path.startswith(FS_VOICEMAIL_DIR + "/") and ".." not in path:
            local = str(Path(VOICEMAIL_DIR) / path[len(FS_VOICEMAIL_DIR) + 1:])
        caller = clean(e.get("VM-Caller-ID-Number"), 32) or "unknown"
        name = clean(e.get("VM-Caller-ID-Name"), 60)
        who = f"{name} {caller}" if name and name != caller else caller
        secs = clean(e.get("VM-Message-Len"), 8) or "?"
        where = f"{', '.join(labels)} (box {box})" if labels else f"extension {box}"
        job = {
            "kind": "voicemail", "tenant": tid, "ext": box, "to": to, "from": f"voicemail@{dom}",
            "subject": f"New voicemail for {where} from {who}",
            "body": (f"You have a new voicemail for {where}.\n\nFrom: {who}\nLength: {secs} s\n"
                     f"Received: {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')}\n"),
        }
        if local and any(m in ("attach", "attach_delete") for m in modes):
            job["attach"] = {"local": local, "filename": f"voicemail-{box}.wav"}
            # Delete only if everyone who set this box up asked for it.
            if all(m == "attach_delete" for m in modes) and UUID_RE.match(str(e.get("VM-UUID") or "")):
                job["delete"] = {"box": box, "domain": dom, "uuid": e["VM-UUID"]}
        return job

    def on_voicemail(self, e, tid, owner, hold=0):
        """The stored job (with its id), or None. hold: see add()."""
        job = self.voicemail_job(e, tid, owner)
        return dict(job, id=self.add(job, hold)) if job else None
