"""Extension status for call handling (services/web-admin/docs/user-settings.md, migrations 023-025, 036).

pbx-provisioner renders each extension's rules into the dial plan; what changes without a settings
change is kept here and handed to FreeSWITCH as global variables the dial plan reads at call time:

  zc_xs_<id>   available | away | dnd | out_of_office | lunch | business_trip (063)
  zc_xh_<id>   open | closed (office hours)
  zc_xrg_<id>  ring-group leg: user/<ext>@<domain>, or error/NO_ANSWER when the status takes no ring-group calls
  zc_sch_<schedule id without dashes>  open | closed | holiday, for inbound call rules (030) that follow
               a business-hours schedule (the file's "schedules")

(<id> = sip_subscribers.id), and as two FreeSWITCH hashes for other dial-plan rules (ring groups), keyed
<ext>@<domain> (mod_hash splits its argument on "/", so the key cannot contain one):

  hash zc_status  available | away | dnd | out_of_office | lunch | business_trip
  hash zc_rg      "1" when the status takes ring-group calls (its forwarding.ring_groups), else "0"

Extensions without a settings row have no entries (an empty lookup: ring as before).
Status, first match wins: manual_status (not auto, status_until empty or
ahead) -> team-chat status dnd/away (collab_profiles via the provisioner's seed, then
zc.<tid>.collab.presence.changed) -> after_hours_status outside office hours -> available.
Recomputed every few seconds (minute-accurate office hours and status_until), on every presence
event, and pushed again after reloadxml or an event-socket reconnect.

Voicemail e-mail (voicemail_email notify|attach|attach_delete): on vm::maintenance leave-message,
mail the linked user with the appliance's SMTP_* settings (no SMTP_HOST = off); attach_delete
removes the message from the box once the mail is accepted.
"""
import asyncio
import json
import logging
import os
import re
import smtplib
import ssl
import time
from datetime import datetime, timezone
from email.message import EmailMessage
from pathlib import Path

import ivr

log = logging.getLogger("pbx-control")
ENV = os.environ.get
STATUS_FILE = Path(ENV("ZEN_DIR", "/zen")) / "ext-status.json"
STATUSES = ("available", "away", "dnd", "out_of_office", "lunch", "business_trip")
RINGS_GROUPS_BY_DEFAULT = ("available", "lunch")   # without a ring_groups entry (lunch acts as available)
TICK_S = float(ENV("EXT_STATUS_TICK_S", "5"))
FS_VOICEMAIL_DIR = ENV("FS_VOICEMAIL_DIR", "/var/lib/freeswitch/storage/voicemail")
VOICEMAIL_DIR = ENV("VOICEMAIL_DIR", "/voicemail")
MAX_ATTACH = 20 * 1024 * 1024
OUR_GLOBAL = re.compile(r"^(zc_x(s|h|rg)_[0-9]+|zc_sch_[0-9a-f]{32})$")
HASHES = ("zc_status", "zc_rg")


def _ts(v):
    if v is None or v == "":
        return None
    try:
        d = datetime.fromisoformat(str(v).replace("Z", "+00:00"))
    except ValueError:
        return None
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


def compute(x, chat, now):
    """(status, hours) for one extension entry of ext-status.json; chat = (status, until) or None."""
    hours = "open"
    if isinstance(x.get("hours"), dict):
        hours = "open" if ivr.schedule_state(x["hours"], now) == "open" else "closed"
    ms = x.get("manual_status") or "auto"
    until = _ts(x.get("status_until"))
    if ms != "auto" and ms in STATUSES and (until is None or now < until):
        return ms, hours
    if chat:
        st, cu = chat
        cu = _ts(cu)
        if st in ("dnd", "away") and (cu is None or now < cu):
            return st, hours
    if hours == "closed":
        a = x.get("after_hours_status")
        return (a if a in STATUSES else "out_of_office"), hours
    return "available", hours


class ExtStatus:
    def __init__(self, ctl):
        self.ctl = ctl
        self.mtime = None
        self.doc = {}           # sid -> entry
        self.schedules = {}     # zc_sch_<id> -> schedule document
        self.generated = 0.0
        self.chat = {}          # user_id -> (status, until, at)
        self.pushed = {}        # variable -> value FreeSWITCH has
        self.wake = asyncio.Event()
        self.esl_seen = False

    # --- inputs
    def load(self):
        try:
            m = STATUS_FILE.stat().st_mtime
        except OSError:
            return
        if m == self.mtime:
            return
        try:
            d = json.loads(STATUS_FILE.read_text())
        except (OSError, ValueError) as ex:
            log.warning("ext-status.json unreadable: %s", ex)
            return
        self.mtime = m
        self.doc = d.get("extensions") or {}
        self.schedules = {k: v for k, v in (d.get("schedules") or {}).items() if OUR_GLOBAL.match(k) and isinstance(v, dict)}
        self.generated = float(d.get("generated_at") or 0)
        for x in self.doc.values():
            uid, seed = x.get("user_id"), x.get("chat")
            if uid and seed and (uid not in self.chat or self.chat[uid][2] < self.generated):
                self.chat[uid] = (seed[0], seed[1], self.generated)
        log.info("extension status inputs loaded: %d extensions", len(self.doc))

    def on_presence(self, tid, data):
        uid = data.get("user_id")
        if not isinstance(uid, str):
            return
        self.chat[uid] = (data.get("status"), data.get("status_until"), time.time())
        self.wake.set()

    def reset(self):
        """FreeSWITCH may have overwritten our values (reloadxml re-applies the dial plan's defaults):
        push everything again, still remembering the keys so entries of removed extensions get deleted."""
        self.pushed = dict.fromkeys(self.pushed)
        self.wake.set()

    async def adopt(self):
        """On (re)connecting to FreeSWITCH: take over the entries it already has (from an earlier
        pbx-control run), so those of extensions removed meanwhile are deleted and the rest re-pushed."""
        pushed = {}
        for line in (await self.ctl.esl.api("global_getvar")).splitlines():
            k, sep, _ = line.partition("=")
            if sep and OUR_GLOBAL.match(k):
                pushed[k] = None
        for realm in HASHES:
            for line in (await self.ctl.esl.api(f"hash_dump db {realm}")).splitlines():
                parts = line.strip().split("/", 2)
                if len(parts) == 3 and parts[0] == "D" and parts[1].startswith(realm + "_"):
                    pushed[f"hash:{realm}:{parts[1][len(realm) + 1:]}"] = None
        self.pushed = pushed

    # --- output
    def wanted(self, now):
        out = {}
        for sid, x in self.doc.items():
            c = self.chat.get(x.get("user_id"))
            st, hours = compute(x, (c[0], c[1]) if c else None, now)
            out[f"zc_xs_{sid}"] = st
            out[f"zc_xh_{sid}"] = hours
            rg = (x.get("ring_groups") or {}).get(st, st in RINGS_GROUPS_BY_DEFAULT)
            out[f"zc_xrg_{sid}"] = f"user/{x['extension']}@{x['domain']}" if rg else "error/NO_ANSWER"
            key = f"{x['extension']}@{x['domain']}"
            out[f"hash:zc_status:{key}"] = st
            out[f"hash:zc_rg:{key}"] = "1" if rg else "0"
        for k, sch in self.schedules.items():
            out[k] = ivr.schedule_state(sch, now)
        return out

    async def set(self, k, v):
        if k.startswith("hash:"):
            _, realm, key = k.split(":", 2)
            cmd = f"hash insert/{realm}/{key}/{v}" if v is not None else f"hash delete/{realm}/{key}"
        else:
            cmd = f"global_setvar {k}={v if v is not None else ''}"
        await self.ctl.esl.api(cmd)

    async def push(self):
        want = self.wanted(datetime.now(timezone.utc))
        for k, v in want.items():
            if self.pushed.get(k) != v:
                await self.set(k, v)
                if k.startswith("zc_xs_") and self.pushed.get(k) is not None:
                    log.info("extension %s status -> %s", k[6:], v)
                self.pushed[k] = v
        for k in [k for k in self.pushed if k not in want]:
            await self.set(k, None)
            del self.pushed[k]

    async def run(self, state):
        while True:
            try:
                await asyncio.wait_for(self.wake.wait(), TICK_S)
            except asyncio.TimeoutError:
                pass
            self.wake.clear()
            if not state.get("esl"):
                self.esl_seen = False
                continue
            try:
                if not self.esl_seen:
                    await self.adopt()
                    self.esl_seen = True
                self.load()
                await self.push()
            except Exception as ex:  # noqa: BLE001
                log.warning("extension status push failed: %s", ex)

    # --- voicemail e-mail
    def entry(self, dom, ext):
        for x in self.doc.values():
            if x.get("domain") == dom and x.get("extension") == ext:
                return x
        return None

    async def on_voicemail(self, e):
        if e.get("VM-Action") != "leave-message":
            return
        dom, ext = e.get("VM-Domain"), e.get("VM-User")
        x = self.entry(dom, ext)
        if not x or not x.get("voicemail_email") or not x.get("email") or not ENV("SMTP_HOST"):
            return
        mode = x["voicemail_email"]
        path = e.get("VM-File-Path") or ""
        local = None
        if path.startswith(FS_VOICEMAIL_DIR + "/") and ".." not in path:
            local = Path(VOICEMAIL_DIR) / path[len(FS_VOICEMAIL_DIR) + 1:]
        caller = (e.get("VM-Caller-ID-Number") or "unknown")[:40]
        name = (e.get("VM-Caller-ID-Name") or "")[:60]
        secs = e.get("VM-Message-Len") or "?"
        msg = EmailMessage()
        msg["From"] = ENV("SMTP_FROM") or f"voicemail@{dom}"
        msg["To"] = x["email"]
        msg["Subject"] = f"New voicemail for {ext} from {name + ' ' if name and name != caller else ''}{caller}"
        msg.set_content(f"You have a new voicemail on extension {ext}.\n\nFrom: {name} {caller}\n"
                        f"Length: {secs} s\nReceived: {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')}\n")
        if mode in ("attach", "attach_delete") and local:
            try:
                data = local.read_bytes()
                if len(data) <= MAX_ATTACH:
                    msg.add_attachment(data, maintype="audio", subtype="wav", filename=f"voicemail-{ext}.wav")
            except OSError as ex:
                log.warning("voicemail %s@%s: recording not readable for the e-mail: %s", ext, dom, ex)
        try:
            await asyncio.get_running_loop().run_in_executor(None, send_mail, msg)
        except Exception as ex:  # noqa: BLE001
            log.error("voicemail e-mail for %s@%s failed: %s", ext, dom, ex)
            return
        log.info("voicemail e-mail sent for %s@%s (%s)", ext, dom, mode)
        if mode == "attach_delete" and e.get("VM-UUID"):
            out = await self.ctl.esl.api(f"vm_delete {ext}@{dom} {e['VM-UUID']}")
            log.info("voicemail %s@%s deleted after e-mail: %s", ext, dom, out[:40])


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
