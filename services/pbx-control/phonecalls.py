"""What the browser phone (services/web-admin/web/src/lib/softphone.ts) needs from the phone system besides SIP.

  zc.<tid>.pbx.cmd.phone_calls  {extension, action: leaving|back, sip_call_ids, at}  -> {ok, calls}
      A page refresh keeps its answered calls: the old page leaves without a BYE and the new page sends a
      re-INVITE on the same SIP dialog. Closing the tab looks the same, so after "leaving" the extension's leg is
      hung up when nobody has said "back" within PHONE_GRACE_S. `at` is the browser's clock (ms), the same for
      both pages, so a "leaving" that arrives after its "back" does nothing.
  zc.<tid>.pbx.cmd.park         {extension, sip_call_id, peer?, peer_name?}  -> {ok, slot, code}
      Parks the other party of this call in the company's own park orbit (valet_park, the lot the dial plan uses),
      so any phone picks it up with the code. Not picked up within PARK_RETURN_S, it rings the parker again.
  zc.<tid>.pbx.cmd.parked       {}  -> {ok, enabled, calls: [{slot, code, number, name, parked_at, parked_by}]}

A call is found by its SIP Call-ID among the extension's own channels, so nobody can act on somebody else's.
"""
import asyncio
import json
import logging
import os
import re
import time

log = logging.getLogger("pbx-control")
PHONE_GRACE_S = float(os.environ.get("PHONE_GRACE_S", "20"))    # RESUME_WITHIN_MS in web/src/lib/phone-calls.ts
PARK_RETURN_S = int(os.environ.get("PARK_RETURN_S", "180"))
EXT_RE = re.compile(r"^[0-9]{3,6}$")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
CALL_ID_RE = re.compile(r"^[\x21-\x7e]{1,200}$")
PARKED_RE = re.compile(r'<extension uuid="([0-9a-f-]{36})">([^<]{1,16})</extension>')
MAX_CALLS = 8


def bad(code, message):
    return {"ok": False, "code": code, "message": message}


def text(v, limit=64):
    """A name or number for a channel variable: one line, no quoting characters."""
    return re.sub(r"\s+", " ", re.sub(r"[\x00-\x1f\x7f'\"\\^{}\[\]$<>|,]", " ", str(v or ""))).strip()[:limit]


class PhoneCalls:
    def __init__(self, ctl):
        self.ctl = ctl
        self.grace = {}       # (tid, extension, sip call id) -> task that hangs the leg up
        self.back_at = {}     # same key -> the browser's time of the last "back"
        self.taken = {}       # (lot, slot) -> until when a slot just given out counts as busy
        self.lock = asyncio.Lock()

    async def rows(self, ext, dom):
        """The extension's own channels (both directions, any phone)."""
        out = await self.ctl.esl.api("show channels as json")
        try:
            rows = json.loads(out).get("rows") or []
        except (ValueError, AttributeError):
            return []
        me = f"{ext}@{dom}"
        return [r["uuid"] for r in rows if UUID_RE.match(r.get("uuid") or "") and (
            r.get("presence_id") == me or (r.get("cid_num") == ext and r.get("context") == dom) or f"/{me}" in (r.get("name") or ""))]

    async def leg(self, ext, dom, sip_call_id):
        for u in await self.rows(ext, dom):
            if await self.ctl.getvar(u, "sip_call_id") == sip_call_id:
                return u
        return None

    # --- page refresh
    async def calls(self, tid, req):
        ext, dom, ids, action = str(req.get("extension") or ""), self.ctl.domain(tid), req.get("sip_call_ids"), req.get("action")
        if not dom:
            return bad("unknown_tenant", "this tenant has no phone system domain")
        if (not EXT_RE.match(ext) or action not in ("leaving", "back") or not isinstance(ids, list) or not 0 < len(ids) <= MAX_CALLS
                or not all(isinstance(i, str) and CALL_ID_RE.match(i) for i in ids)):
            return bad("invalid", "extension, action and sip_call_ids are required")
        at = req.get("at") if isinstance(req.get("at"), (int, float)) else time.time() * 1000
        old = time.time() * 1000 - 3_600_000
        self.back_at = {k: v for k, v in self.back_at.items() if v > old}
        n = 0
        for cid in ids:
            key = (tid, ext, cid)
            if action == "back":
                self.back_at[key] = at
                task = self.grace.pop(key, None)
                if task:
                    task.cancel()
                    n += 1
            elif key not in self.grace and at > self.back_at.get(key, 0):
                self.grace[key] = asyncio.create_task(self.wait_for_page(key, dom))
                n += 1
        return {"ok": True, "calls": n}

    async def wait_for_page(self, key, dom):
        tid, ext, cid = key
        try:
            await asyncio.sleep(PHONE_GRACE_S)
            leg = await self.leg(ext, dom, cid)
            if not leg:
                return
            # The page may be back without having been able to say so: then its audio still arrives.
            before = await self.packets(leg)
            if before is not None:
                await asyncio.sleep(2)
                now = await self.packets(leg)
                if now is not None and now > before:
                    return
            log.info("phone %s left its call %s and did not come back: hanging up", ext, leg)
            await self.ctl.esl.api(f"uuid_kill {leg} NORMAL_CLEARING")
        except Exception as ex:  # noqa: BLE001
            log.error("ending the call of a closed phone page failed: %s", ex)
        finally:
            if self.grace.get(key) is asyncio.current_task():
                del self.grace[key]

    async def packets(self, leg):
        await self.ctl.esl.api(f"uuid_set_media_stats {leg}")
        v = await self.ctl.getvar(leg, "rtp_audio_in_media_packet_count")
        return int(v) if v and v.isdigit() else None

    # --- park
    async def orbit(self, tid, dom):
        """(lot, slots, code of a slot) of this company's park codes, or None when parking is off."""
        codes = {"park_auto": "*70"}  # the ZenConnect set, also what the dial plan has without a database
        if self.ctl.fc.db.on:
            codes = await asyncio.to_thread(self.ctl.fc.db.park_codes, tid)
        if codes.get("park_auto"):
            return f"zen_{dom}", [str(n) for n in range(7001, 7100)], lambda s: s
        if codes.get("unpark_slot"):
            return f"zcslot_{dom}", [str(n) for n in range(10)], lambda s: codes["unpark_slot"] + s
        return None

    async def parked_in(self, lot):
        return [(u, s) for u, s in PARKED_RE.findall(await self.ctl.esl.api(f"valet_info {lot}"))]

    async def park(self, tid, req):
        ext, dom, cid = str(req.get("extension") or ""), self.ctl.domain(tid), req.get("sip_call_id")
        if not dom:
            return bad("unknown_tenant", "this tenant has no phone system domain")
        if not EXT_RE.match(ext) or not isinstance(cid, str) or not CALL_ID_RE.match(cid):
            return bad("invalid", "extension and sip_call_id are required")
        orbit = await self.orbit(tid, dom)
        if not orbit:
            return bad("park_off", "call parking is turned off for this company")
        lot, slots, code = orbit
        leg = await self.leg(ext, dom, cid)
        if not leg:
            return bad("call_gone", "no such call")
        other = await self.ctl.getvar(leg, "bridge_uuid") or await self.ctl.getvar(leg, "signal_bond")
        if not other or not UUID_RE.match(other) or (await self.ctl.esl.api(f"uuid_exists {other}")).strip() != "true":
            return bad("not_connected", "only a call with another person can be parked")
        async with self.lock:
            now = time.monotonic()
            self.taken = {k: t for k, t in self.taken.items() if t > now}
            used = {s for _, s in await self.parked_in(lot)}
            slot = next((s for s in slots if s not in used and (lot, s) not in self.taken), None)
            if slot is None:
                return bad("park_full", "every park slot is in use")
            self.taken[(lot, slot)] = now + 10
        for k, v in (("zc_park_number", text(req.get("peer"))), ("zc_park_name", text(req.get("peer_name"))),
                     ("zc_parked_by", ext), ("zc_parked_at", str(int(time.time()))), ("valet_announce_slot", "false"),
                     ("valet_parking_timeout", str(PARK_RETURN_S)), ("valet_parking_orbit_exten", ext),
                     ("valet_parking_orbit_dialplan", "XML"), ("valet_parking_orbit_context", dom)):
            await self.ctl.esl.api(f"uuid_setvar {other} {k} {v}".rstrip())  # an empty value unsets
        await self.ctl.stop_queue_media(other)
        out = await self.ctl.esl.api(f"uuid_transfer {other} 'valet_park:{lot} {slot}' inline")
        if not out.startswith("+OK"):
            self.taken.pop((lot, slot), None)
            return bad("call_gone", out.strip()[:120])
        if other in self.ctl.calls:
            self.ctl.calls[other].peer_ext = None  # until the next bridge
        log.info("phone %s parked %s in %s", ext, other, slot)
        return {"ok": True, "slot": slot, "code": code(slot)}

    async def parked(self, tid, _req):
        dom = self.ctl.domain(tid)
        if not dom:
            return bad("unknown_tenant", "this tenant has no phone system domain")
        orbit = await self.orbit(tid, dom)
        if not orbit:
            return {"ok": True, "enabled": False, "calls": []}
        lot, _, code = orbit
        calls = []
        for u, slot in await self.parked_in(lot):
            since = await self.ctl.getvar(u, "zc_parked_at")
            # Parked from a desk phone (*70): the caller as the phone system knows them.
            calls.append({"slot": slot, "code": code(slot),
                          "number": await self.ctl.getvar(u, "zc_park_number") or await self.ctl.getvar(u, "caller_id_number"),
                          "name": await self.ctl.getvar(u, "zc_park_name") or None,
                          "parked_at": int(since) if since and since.isdigit() else None,
                          "parked_by": await self.ctl.getvar(u, "zc_parked_by")})
        return {"ok": True, "enabled": True, "calls": sorted(calls, key=lambda c: c["slot"])}
