"""Alerts to installed web phones for calls that pbx-control places itself: queue offers (campaign calls reach
agents this way too), callbacks and agent-first calls (preview campaigns, click to call).

A call to an extension's own number, and to a ring group, is offered by the dial plan with a pickup leg
(render.phone_offer, groups.py; Control.phone_alert publishes those). FreeSWITCH only makes pickup legs inside a
caller's bridge, so for calls that start from here the alert has an attempt id of its own:

  start()   zc.<tid>.phone.offer {extension, attempt, ringing: true, seconds, source}: web-admin sends the push
  app       opens, registers and dials *981*<attempt>; the dial plan finds no pickup leg, raises zc::phone and parks
  resume()  checks tenant, extension and attempt, then hands the parked leg to whoever placed the call (take)
  stop()    the same event with ringing: false: answered, cancelled, declined or timed out

The provisioner writes which extensions have an app with alerts on to phone-lines.json: {tenant id: [extension]}.
No caller number, name or queue is ever part of an alert.
"""
import asyncio
import json
import logging
import os
import re
import time
import uuid
from collections import OrderedDict
from pathlib import Path

log = logging.getLogger("pbx-control")
LINES_FILE = Path(os.environ.get("ZEN_DIR", "/zen")) / "phone-lines.json"
RESUME_RE = re.compile(r"^(?:\*|%2a)981(?:\*|%2a)([0-9a-f]{8}-[0-9a-f-]{27})$", re.I)
SOURCES = ("queue", "campaign", "callback", "direct")
DECLINED = ("USER_BUSY", "CALL_REJECTED")  # somebody at the phone said no: do not keep offering it to the app
KEEP = 2000


class PhoneAlerts:
    def __init__(self, ctl):
        self.ctl = ctl
        self.offers = {}              # attempt -> {tid, ext, source, until, take, task}
        self.known = OrderedDict()    # attempts from here, also ended ones: their legs are not calls of their own
        self.mtime = None
        self.lines = {}

    def has_app(self, tid, ext):
        try:
            m = LINES_FILE.stat().st_mtime
        except OSError:
            return False
        if m != self.mtime:
            try:
                doc = json.loads(LINES_FILE.read_text())
                self.lines = {t: set(x) for t, x in doc.items()}
                self.mtime = m
            except (OSError, ValueError, AttributeError, TypeError) as ex:
                log.warning("phone-lines.json unreadable: %s", type(ex).__name__)
        return ext in self.lines.get(tid, ())

    async def start(self, tid, ext, source, seconds, take, expired=None):
        """Alert the extension's app, if it has one. take(leg) -> bool gets the app's parked leg; expired() runs when
        nobody answered in time. Returns the attempt, or None without an app."""
        if not self.has_app(tid, ext):
            return None
        attempt = str(uuid.uuid4())
        o = {"tid": tid, "ext": ext, "source": source, "until": time.monotonic() + seconds, "take": take,
             "expired": expired}
        self.offers[attempt] = o
        self.known[attempt] = True
        while len(self.known) > KEEP:
            self.known.popitem(last=False)
        o["task"] = asyncio.create_task(self._expire(attempt, seconds))
        await self._publish(attempt, o, True, seconds)
        return attempt

    def live(self, attempt, margin=1.0):
        """Seconds the offer still has, 0 when it is over (or about to be)."""
        o = self.offers.get(attempt)
        left = o["until"] - time.monotonic() if o else 0
        return left if left > margin else 0

    async def stop(self, attempt):
        o = self.offers.pop(attempt, None)
        if not o:
            return
        if o["task"] is not asyncio.current_task():
            o["task"].cancel()
        await self._publish(attempt, o, False, 1)

    async def _expire(self, attempt, seconds):
        try:
            await asyncio.sleep(seconds)
            o = self.offers.get(attempt)
            await self.stop(attempt)
            if o and o["expired"]:
                await o["expired"]()
        except Exception as ex:  # noqa: BLE001
            log.error("phone alert timeout failed: %s", type(ex).__name__)

    async def _publish(self, attempt, o, ringing, seconds):
        try:
            await self.ctl.publish_core(o["tid"], "phone", "offer", {
                "extension": o["ext"], "attempt": attempt, "ringing": ringing,
                "seconds": max(1, min(120, int(seconds))), "source": o["source"]}, "extension/" + o["ext"])
        except Exception:  # noqa: BLE001
            log.warning("phone offer unavailable")

    def ours(self, e):
        """True for the app's leg of an alert from here (by the number it dialled)."""
        m = RESUME_RE.match(e.get("Caller-Destination-Number") or "")
        return bool(m) and m[1].lower() in self.known

    async def resume(self, e, tid):
        """CUSTOM zc::phone: an app dialled *981*<attempt> and is parked, not yet answered."""
        leg, ext = e.get("Unique-ID"), e.get("variable_zc_caller_ext") or ""
        attempt = (e.get("variable_zc_resume_id") or "").lower()
        o = self.offers.get(attempt)
        try:
            if (o and leg and tid == o["tid"] and ext == o["ext"] and e.get("variable_zc_dir") == "internal"
                    and self.live(attempt, 0) and await o["take"](leg)):
                await self.stop(attempt)
                return
        except Exception as ex:  # noqa: BLE001
            log.error("phone answer failed: %s", ex)
        if leg:  # too late, or not this phone's: it was never a call, so it gets no call record either
            await self.ctl.esl.api(f"uuid_setvar {leg} process_cdr false")
            await self.ctl.esl.api(f"uuid_kill {leg} CALL_REJECTED")
