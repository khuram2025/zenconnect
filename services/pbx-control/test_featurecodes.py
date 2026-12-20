"""Unit tests for featurecodes.py (feature codes that change something: status, queue log in/out, hot
desking; migrations 048/049) with a fake event socket, fake NATS and a fake database. Synthetic calls
only; no FreeSWITCH, no network.

Run: python -m unittest -v test_featurecodes   (needs nats-py, as in the Dockerfile)
"""
import asyncio
from datetime import datetime, timezone
import json
import os
import tempfile
import unittest

os.environ.setdefault("ZEN_DIR", tempfile.mkdtemp(prefix="zc-fc-test-"))
os.environ.pop("PGPASSWORD", None)

import featurecodes as fcm  # noqa: E402
# PBX and IVR modules capture fixture paths at import. Let discovery finish first.
def setUpModule():
    global pc, extstatus
    import extstatus
    import pbx_control as pc

TID = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"
OTHER = "0b7f2c1e-1111-4222-8333-944455556666"
DOM = "acme.test"
CALL = "6c0c1e0e-1b8a-4b4a-9b8b-1b7d6a4c2f10"
PINS = {"1001": "4321", "1002": "98765"}


class FakeEsl:
    def __init__(self):
        self.cmds = []
        self.hash = {}

    async def api(self, cmd):
        self.cmds.append(cmd)
        if cmd.startswith("user_data "):
            user = cmd.split(" ")[1].split("@")[0]
            return PINS.get(user, "")
        if cmd.startswith("hash insert/"):
            realm, key, val = cmd[len("hash insert/"):].split("/", 2)
            self.hash[f"{realm}/{key}"] = val
        elif cmd.startswith("hash delete/"):
            self.hash.pop(cmd[len("hash delete/"):], None)
        elif cmd.startswith("hash_dump db "):
            realm = cmd.split(" ")[-1]
            return "\n".join(f"D/{realm}_{k.split('/', 1)[1]}/{v}" for k, v in self.hash.items() if k.startswith(realm + "/"))
        return "+OK"

    def transfers(self):
        return [c for c in self.cmds if c.startswith("uuid_transfer ")]


class FakeDb:
    """pbx_feature_set_status() and pbx_hotdesk_sessions as the migrations define them."""
    on = True

    def __init__(self):
        self.exts = {(TID, e) for e in ("1001", "1002", "1003", "1999", "1998")} | {(OTHER, "1001")}
        self.status = {}
        self.sessions = {}   # (tid, desk) -> user
        self.version = {}

    def set_status(self, tid, ext, status):
        if (tid, ext) not in self.exts:
            return None
        self.status[(tid, ext)] = status
        self.version[(tid, ext)] = self.version.get((tid, ext), 0) + 1
        return self.version[(tid, ext)]

    def hotdesk_login(self, tid, desk, user):
        if (tid, desk) not in self.exts or (tid, user) not in self.exts:
            return False
        for k in [k for k, v in self.sessions.items() if k[0] == tid and (k[1] in (desk, user) or v in (desk, user))]:
            del self.sessions[k]
        self.sessions[(tid, desk)] = user
        return True

    def hotdesk_logout(self, tid, desk):
        return 1 if self.sessions.pop((tid, desk), None) else 0

    def hotdesk_all(self):
        return [(tid, DOM, desk, user) for (tid, desk), user in self.sessions.items()]


class FakeMsg:
    def __init__(self, data):
        self.data = json.dumps(data).encode()


class FakeNc:
    def __init__(self):
        self.requests = []
        self.reply = {"ok": True, "state": "available"}

    async def request(self, subject, body, timeout=None):
        self.requests.append((subject, json.loads(body)))
        if self.reply is None:
            raise asyncio.TimeoutError()
        return FakeMsg(self.reply)


class FakeJs:
    def __init__(self):
        self.events = []

    async def publish(self, subject, body, **_):
        self.events.append((subject, json.loads(body)))


def event(feature, ext="1999", arg="", pin=None, tid=TID):
    e = {"Event-Name": "CUSTOM", "Event-Subclass": "zc::feature", "Unique-ID": CALL, "variable_zc_tenant_id": tid,
         "variable_zc_feature": feature, "variable_zc_caller_ext": ext, "variable_zc_feature_arg": arg}
    if pin is not None:
        e["variable_zc_hd_pin"] = pin
    return e


class Base(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.js, self.nc = FakeJs(), FakeNc()
        self.ctl = pc.Control(self.nc, self.js)
        self.esl = FakeEsl()
        self.ctl.esl = self.esl
        self.ctl.tenants = {TID: DOM, OTHER: "other.test"}
        self.ctl.domain = lambda tid: self.ctl.tenants.get(tid)
        self.db = FakeDb()
        self.ctl.fc.db = self.db
        self.fc = self.ctl.fc

    async def run_event(self, e):
        self.esl.cmds.clear()
        await self.ctl.on_event(e)
        # on_event hands the work to a task, and database calls run in the default executor,
        # so wait on the clock (up to 2 s) rather than a fixed number of loop turns.
        for _ in range(200):
            await asyncio.sleep(0.01)
            if self.esl.transfers():
                break
        return self.esl.transfers()


class Dispatch(Base):
    async def test_subscribed(self):
        self.assertIn("zc::feature", pc.ESL_EVENTS.split())

    async def test_unknown_feature_ignored(self):
        self.assertEqual(await self.run_event(event("format_disk")), [])

    async def test_without_caller_extension_refused(self):
        out = await self.run_event(event("acd_login", ext=""))
        self.assertEqual(out, [f"uuid_transfer {CALL} zc_feature_failed XML {DOM}"])
        self.assertEqual(self.nc.requests, [])


class Status(Base):
    async def test_status_set_and_announced(self):
        self.ctl.xs.doc = {"7": {"domain": DOM, "extension": "1999", "manual_status": "auto"}}
        out = await self.run_event(event("status", arg="dnd"))
        self.assertEqual(out, [f"uuid_transfer {CALL} zc_feature_ok XML {DOM}"])
        self.assertEqual(self.db.status[(TID, "1999")], "dnd")
        self.assertEqual(self.ctl.xs.doc["7"]["manual_status"], "dnd")   # in effect before the next render
        subj, env = self.js.events[-1]
        self.assertEqual(subj, f"zc.{TID}.pbx.extension.updated")
        self.assertEqual((env["tenantid"], env["data"]["extension"], env["data"]["settings_version"]), (TID, "1999", 1))

    async def test_lunch_and_business_trip(self):
        # 063: *33 / *34 once the company's status map sends 3 / 4 there (the dial plan passes the name)
        self.ctl.xs.doc = {"7": {"domain": DOM, "extension": "1999", "manual_status": "auto"}}
        for st in ("lunch", "business_trip"):
            out = await self.run_event(event("status", arg=st))
            self.assertEqual(out, [f"uuid_transfer {CALL} zc_feature_ok XML {DOM}"])
            self.assertEqual(self.db.status[(TID, "1999")], st)
            self.assertEqual(self.ctl.xs.doc["7"]["manual_status"], st)

    async def test_lunch_and_business_trip_take_effect(self):
        now = datetime(2026, 12, 9, 10, 0, tzinfo=timezone.utc)
        x = {"domain": DOM, "extension": "1999", "manual_status": "lunch", "status_until": None}
        self.assertEqual(extstatus.compute(x, ("dnd", None), now), ("lunch", "open"))   # manual wins over team chat
        x["status_until"] = "2026-12-09T09:59:00+00:00"                                  # expired: back to auto
        self.assertEqual(extstatus.compute(x, None, now), ("available", "open"))
        self.ctl.xs.doc = {"7": {**x, "manual_status": "business_trip", "status_until": "2026-12-09T12:00:00Z"},
                           "8": {"domain": DOM, "extension": "1998", "manual_status": "lunch"},
                           "9": {"domain": DOM, "extension": "1997", "manual_status": "lunch",
                                 "ring_groups": {"lunch": False}}}
        w = self.ctl.xs.wanted(now)
        self.assertEqual((w["zc_xs_7"], w["zc_xs_8"]), ("business_trip", "lunch"))
        self.assertEqual(w[f"hash:zc_status:1999@{DOM}"], "business_trip")
        # without the provisioner's ring_groups entry: lunch takes ring-group calls like available, business trip not
        self.assertEqual((w[f"hash:zc_rg:1998@{DOM}"], w[f"hash:zc_rg:1999@{DOM}"], w[f"hash:zc_rg:1997@{DOM}"]), ("1", "0", "0"))

    async def test_bad_status_refused(self):
        out = await self.run_event(event("status", arg="party"))
        self.assertEqual(out, [f"uuid_transfer {CALL} zc_feature_failed XML {DOM}"])
        self.assertEqual(self.db.status, {})

    async def test_database_error_is_a_failure(self):
        def boom(*_):
            raise RuntimeError("db down")
        self.db.set_status = boom
        out = await self.run_event(event("status", arg="away"))
        self.assertEqual(out, [f"uuid_transfer {CALL} zc_feature_failed XML {DOM}"])


class Queues(Base):
    async def test_login_logout(self):
        out = await self.run_event(event("acd_login", ext="1002"))
        self.assertEqual(out, [f"uuid_transfer {CALL} zc_feature_ok XML {DOM}"])
        subj, body = self.nc.requests[-1]
        self.assertEqual(subj, f"zc.{TID}.queue.cmd.agent_state")
        self.assertEqual(body["tenantid"], TID)
        self.assertEqual(body["data"], {"extension": "1002", "state": "available", "reason": "feature_code"})
        await self.run_event(event("acd_logout", ext="1002"))
        self.assertEqual(self.nc.requests[-1][1]["data"]["state"], "logged_out")

    async def test_acd_refusal_and_no_acd(self):
        self.nc.reply = {"ok": False, "code": "not_agent"}
        self.assertEqual(await self.run_event(event("acd_login")), [f"uuid_transfer {CALL} zc_feature_failed XML {DOM}"])
        self.nc.reply = None
        self.assertEqual(await self.run_event(event("acd_login")), [f"uuid_transfer {CALL} zc_feature_failed XML {DOM}"])


class HotDesk(Base):
    async def test_login_logout(self):
        out = await self.run_event(event("hotdesk_login", ext="1999", arg="1001", pin="4321"))
        self.assertEqual(out, [f"uuid_transfer {CALL} zc_feature_ok XML {DOM}"])
        self.assertIn(f"uuid_setvar {CALL} zc_hd_pin", self.esl.cmds)          # PIN removed from the channel
        self.assertLess(self.esl.cmds.index(f"uuid_setvar {CALL} zc_hd_pin"), self.esl.cmds.index(out[0]))
        self.assertEqual(self.esl.hash, {f"zchd/1001@{DOM}": "1999", f"zchdr/1999@{DOM}": "1001"})
        self.assertFalse(any("4321" in c for c in self.esl.cmds if not c.startswith("user_data")))
        out = await self.run_event(event("hotdesk_logout", ext="1999"))
        self.assertEqual(out, [f"uuid_transfer {CALL} zc_feature_ok XML {DOM}"])
        self.assertEqual(self.esl.hash, {})

    async def test_moving_desk_replaces_the_old_session(self):
        await self.run_event(event("hotdesk_login", ext="1999", arg="1001", pin="4321"))
        await self.run_event(event("hotdesk_login", ext="1998", arg="1001", pin="4321"))
        self.assertEqual(self.esl.hash, {f"zchd/1001@{DOM}": "1998", f"zchdr/1998@{DOM}": "1001"})
        await self.run_event(event("hotdesk_login", ext="1998", arg="1002", pin="98765"))
        self.assertEqual(self.esl.hash, {f"zchd/1002@{DOM}": "1998", f"zchdr/1998@{DOM}": "1002"})

    async def test_wrong_pin_and_lockout(self):
        for _ in range(fcm.PIN_MAX_FAILS):
            out = await self.run_event(event("hotdesk_login", arg="1001", pin="0000"))
            self.assertEqual(out, [f"uuid_transfer {CALL} zc_feature_failed XML {DOM}"])
        # locked now: even the right PIN is refused, and the PIN is not checked any more
        self.esl.cmds.clear()
        out = await self.run_event(event("hotdesk_login", arg="1001", pin="4321"))
        self.assertEqual(out, [f"uuid_transfer {CALL} zc_feature_failed XML {DOM}"])
        self.assertFalse(any(c.startswith("user_data") for c in self.esl.cmds))
        self.assertEqual(self.esl.hash, {})
        # another extension is not locked
        out = await self.run_event(event("hotdesk_login", arg="1002", pin="98765"))
        self.assertEqual(out, [f"uuid_transfer {CALL} zc_feature_ok XML {DOM}"])

    async def test_refusals(self):
        for e in (event("hotdesk_login", arg="1001", pin=""),           # no PIN typed
                  event("hotdesk_login", arg="1003", pin="1234"),       # extension without a PIN
                  event("hotdesk_login", ext="1001", arg="1001", pin="4321"),  # yourself
                  event("hotdesk_login", arg="7777", pin="4321"),       # not an extension of the company
                  event("hotdesk_login", arg="10a1", pin="4321")):
            self.assertEqual(await self.run_event(e), [f"uuid_transfer {CALL} zc_feature_failed XML {DOM}"], e)
        self.assertEqual(self.esl.hash, {})

    async def test_reconcile_heals(self):
        # FreeSWITCH has a stale entry (session ended in web-admin while pbx-control was down)
        self.esl.hash = {f"zchd/1002@{DOM}": "1998", f"zchdr/1998@{DOM}": "1002"}
        self.db.sessions = {(TID, "1999"): "1001"}
        await self.fc.adopt()
        await self.fc.reconcile()
        self.assertEqual(self.esl.hash, {f"zchd/1001@{DOM}": "1999", f"zchdr/1999@{DOM}": "1001"})

    async def test_hash_entries_skip_bad_rows(self):
        rows = [(TID, DOM, "1999", "1001"), (TID, "evil/dom", "1998", "1002"), (TID, DOM, "x", "1003")]
        self.assertEqual(fcm.hash_entries(rows), {f"zchd/1001@{DOM}": "1999", f"zchdr/1999@{DOM}": "1001"})


if __name__ == "__main__":
    unittest.main()
