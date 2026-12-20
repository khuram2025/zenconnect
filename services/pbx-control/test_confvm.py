"""Unit tests for the conference access number (056, featurecodes.conference_join) and voicemail retention
(057, vmretention.py) with a fake event socket and a fake database. Synthetic PINs and messages only; no
FreeSWITCH, no network.

Run: python -m unittest -v test_confvm   (needs nats-py, as in the Dockerfile)
"""
import asyncio
import base64
import datetime as dt
import hashlib
import os
import tempfile
import unittest

os.environ.setdefault("ZEN_DIR", tempfile.mkdtemp(prefix="zc-cv-test-"))
os.environ.pop("PGPASSWORD", None)

import featurecodes as fcm  # noqa: E402
def setUpModule():
    global pc
    import pbx_control as pc

import vmretention as vr  # noqa: E402
from test_featurecodes import CALL, DOM, OTHER, TID, FakeDb, FakeEsl, FakeJs, FakeNc  # noqa: E402

ORG_PIN, PART_PIN = "482913", "7351"   # synthetic


def scrypt_hash(pin, salt=b"0123456789abcdef"):
    """The format web-admin writes (services/web-admin/server/src/lib/pin-hash.ts)."""
    key = hashlib.scrypt(pin.encode(), salt=salt, n=16384, r=8, p=1, dklen=32)
    return f"scrypt$16384$8$1${base64.b64encode(salt).decode()}${base64.b64encode(key).decode()}"


ORG_HASH, PART_HASH = scrypt_hash(ORG_PIN), scrypt_hash(PART_PIN, b"fedcba9876543210")


class ConfDb(FakeDb):
    def __init__(self):
        super().__init__()
        self.rooms = {
            (TID, "100"): {"organizer": ORG_HASH, "participant": PART_HASH, "max_members": 3, "end_with_organizer": False},
            (TID, "200"): {"organizer": ORG_HASH, "participant": None, "max_members": 25, "end_with_organizer": True},
        }

    def conference_room(self, tid, room):
        return self.rooms.get((tid, room))


class ConfEsl(FakeEsl):
    def __init__(self):
        super().__init__()
        self.counts = {}

    async def api(self, cmd):
        if cmd.startswith("conference ") and cmd.endswith(" count"):
            self.cmds.append(cmd)
            name = cmd.split(" ")[1]
            return str(self.counts[name]) if name in self.counts else f"-ERR Conference {name} not found"
        return await super().api(cmd)


def conf_event(room, pin, ext="", tid=TID):
    return {"Event-Name": "CUSTOM", "Event-Subclass": "zc::feature", "Unique-ID": CALL, "variable_zc_tenant_id": tid,
            "variable_zc_feature": "conference_join", "variable_zc_caller_ext": ext, "variable_zc_feature_arg": room,
            "variable_zc_conf_pin": pin}


class Base(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.ctl = pc.Control(FakeNc(), FakeJs())
        self.esl = ConfEsl()
        self.ctl.esl = self.esl
        self.ctl.tenants = {TID: DOM, OTHER: "other.test"}
        self.ctl.domain = lambda tid: self.ctl.tenants.get(tid)
        self.db = ConfDb()
        self.ctl.fc.db = self.db

    async def join(self, room, pin, **kw):
        self.esl.cmds.clear()
        await self.ctl.on_event(conf_event(room, pin, **kw))
        for _ in range(300):
            await asyncio.sleep(0.01)
            if self.esl.transfers():
                break
        return self.esl.transfers()

    def setvars(self):
        return [c for c in self.esl.cmds if c.startswith("uuid_setvar_multi ")]


class Scrypt(unittest.TestCase):
    def test_hash_format_and_check(self):
        self.assertRegex(ORG_HASH, fcm.SCRYPT_RE)
        self.assertTrue(fcm.scrypt_ok(ORG_HASH, ORG_PIN))
        self.assertFalse(fcm.scrypt_ok(ORG_HASH, PART_PIN))
        self.assertFalse(fcm.scrypt_ok(ORG_HASH, ""))
        for bad in ("", "plain", ORG_PIN, "scrypt$1024$8$1$AAAA$BBBB", None):
            self.assertFalse(fcm.scrypt_ok(bad, ORG_PIN), bad)

    def test_migration_check_matches(self):
        sql = open(os.path.join(os.path.dirname(__file__), "..", "..", "deploy", "compose", "migrations",
                                "056_conference_access.sql")).read()
        self.assertIn(r"'^scrypt\$16384\$8\$1\$[A-Za-z0-9+/]{22}={0,2}\$[A-Za-z0-9+/]{43}=?$'", sql)


class Conference(Base):
    async def test_organizer_joins_as_moderator(self):
        out = await self.join("100", ORG_PIN)
        self.assertEqual(out, [f"uuid_transfer {CALL} zc_conference_enter XML {DOM}"])
        self.assertEqual(self.setvars(), [f"uuid_setvar_multi {CALL} zc_conf_name=zcc-100-{DOM};zc_conf_role=moderator;"
                                          "zc_conf_flags=moderator"])
        self.assertIn(f"uuid_setvar {CALL} zc_conf_pin", self.esl.cmds)          # PIN removed from the channel
        self.assertLess(self.esl.cmds.index(f"uuid_setvar {CALL} zc_conf_pin"), len(self.esl.cmds) - 2)

    async def test_end_with_organizer(self):
        await self.join("200", ORG_PIN)
        self.assertIn("zc_conf_flags=moderator|endconf", self.setvars()[0])

    async def test_participant_waits_for_organizer(self):
        out = await self.join("100", PART_PIN)
        self.assertEqual(out, [f"uuid_transfer {CALL} zc_conference_enter XML {DOM}"])
        self.assertIn("zc_conf_role=member;zc_conf_flags=wait-mod", self.setvars()[0])

    async def test_no_participant_pin(self):
        # a room without a participant PIN: # alone joins (and waits); the organizer PIN is still required to start
        await self.join("200", "")
        self.assertIn("zc_conf_flags=wait-mod", self.setvars()[0])
        out = await self.join("100", "")      # room 100 has a participant PIN: # alone is refused
        self.assertEqual(out, [f"uuid_transfer {CALL} zc_feature_failed XML {DOM}"])
        self.assertEqual(self.setvars(), [])

    async def test_wrong_pin_and_unknown_room(self):
        for room, pin in (("100", "0000"), ("100", "123"), ("300", ORG_PIN), ("12", ORG_PIN), ("100", "12a4"), ("200", "9999")):
            out = await self.join(room, pin)
            self.assertEqual(out, [f"uuid_transfer {CALL} zc_feature_failed XML {DOM}"], (room, pin))
            self.assertEqual(self.setvars(), [], (room, pin))

    async def test_other_company_room_never(self):
        out = await self.join("100", ORG_PIN, tid=OTHER)
        self.assertEqual(out, [f"uuid_transfer {CALL} zc_feature_failed XML other.test"])

    async def test_lockout(self):
        for _ in range(fcm.PIN_MAX_FAILS):
            await self.join("100", "1111")
        out = await self.join("100", ORG_PIN)     # even the right PIN, for 15 minutes
        self.assertEqual(out, [f"uuid_transfer {CALL} zc_feature_failed XML {DOM}"])
        self.assertEqual(await self.join("200", ORG_PIN), [f"uuid_transfer {CALL} zc_conference_enter XML {DOM}"])  # other rooms fine
        self.ctl.fc.fails[("conference", TID, "100")] = [t - fcm.PIN_WINDOW_S - 1 for t in self.ctl.fc.fails[("conference", TID, "100")]]
        self.assertEqual(await self.join("100", ORG_PIN), [f"uuid_transfer {CALL} zc_conference_enter XML {DOM}"])

    async def test_full_room(self):
        self.esl.counts[f"zcc-100-{DOM}"] = 3
        self.assertEqual(await self.join("100", ORG_PIN), [f"uuid_transfer {CALL} zc_feature_failed XML {DOM}"])
        self.esl.counts[f"zcc-100-{DOM}"] = 2
        self.assertEqual(await self.join("100", ORG_PIN), [f"uuid_transfer {CALL} zc_conference_enter XML {DOM}"])

    async def test_outside_caller_may_join(self):
        # callers from an IVR or a DID have no company extension; the PIN is what protects the room
        out = await self.join("100", ORG_PIN, ext="")
        self.assertEqual(out, [f"uuid_transfer {CALL} zc_conference_enter XML {DOM}"])

    async def test_never_dials(self):
        await self.join("100", ORG_PIN)
        for c in self.esl.cmds:
            self.assertFalse(c.startswith(("originate", "bgapi", "conference zcc-100-acme.test dial", "conference zcc-100-acme.test bgdial")), c)


def msg(mid, days_old, now, length=5, box="1001"):
    created = (now - dt.timedelta(days=days_old)).replace(microsecond=0)
    return {"id": mid, "created_at": created.isoformat().replace("+00:00", "Z"), "duration_seconds": length, "box": box}


NOW = dt.datetime(2026, 12, 9, 12, 0, tzinfo=dt.timezone.utc)
M_OLD = "0190c3c4-1111-7000-8000-000000000001"
M_NEW = "0190c3c4-1111-7000-8000-000000000002"
M_EDGE = "0190c3c4-1111-7000-8000-000000000003"


class RetDb:
    on = True

    def __init__(self, purge=False, days=30):
        self.pol = [(TID, days, purge)]
        self.runs = []

    def policies(self, tid=None):
        return [p for p in self.pol if tid in (None, p[0])]

    def mailboxes(self, tid):
        return ["1001", "1002", "bad"] if tid == TID else []

    def record(self, tid, run):
        self.runs.append((tid, dict(run)))
        return len(self.runs)


class Retention(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.ctl = pc.Control(FakeNc(), FakeJs())
        self.esl = FakeEsl()
        self.ctl.esl = self.esl
        self.ctl.tenants = {TID: DOM}
        self.ctl.domain = lambda tid: self.ctl.tenants.get(tid)
        self.boxes = {"1001": [msg(M_OLD, 31, NOW, 12), msg(M_NEW, 2, NOW), msg(M_EDGE, 29, NOW)],
                      "1002": [msg("not-a-uuid", 90, NOW), {"id": M_EDGE, "created_at": None}]}

        async def vm_messages(box, dom, msg_id=None):
            self.assertEqual(dom, DOM)
            return list(self.boxes.get(box, []))
        self.ctl.vm_messages = vm_messages

    def deletes(self):
        return [c for c in self.esl.cmds if c.startswith("vm_delete")]

    def test_due(self):
        self.assertEqual([m["id"] for m in vr.due(self.boxes["1001"], 30, NOW)], [M_OLD])
        self.assertEqual(vr.due(self.boxes["1002"], 30, NOW), [])     # no id or no time: never
        self.assertEqual(vr.due([{"id": M_OLD, "created_at": "2026-01-01T00:00:00"}], 30, NOW), [])  # no zone

    async def test_report_only_until_activated(self):
        r = vr.Retention(self.ctl, RetDb(purge=False))
        run = await r.run_tenant(TID, 30, False, NOW)
        self.assertEqual(self.deletes(), [])
        self.assertEqual((run["mode"], run["mailboxes"], run["messages"], run["messages_due"], run["seconds_due"], run["deleted"]),
                         ("report", 2, 5, 1, 12, 0))

    async def test_purge_deletes_by_id_only(self):
        run = await vr.Retention(self.ctl, RetDb(purge=True)).run_tenant(TID, 30, True, NOW)
        self.assertEqual(self.deletes(), [f"vm_delete 1001@{DOM} {M_OLD}"])
        self.assertEqual((run["mode"], run["deleted"], run["errors"]), ("purge", 1, 0))
        for c in self.deletes():   # never the whole mailbox
            self.assertRegex(c, r"^vm_delete [0-9]+@\S+ [0-9a-f-]{36}$")

    async def test_run_once_follows_policy_and_records(self):
        db = RetDb(purge=False)
        r = vr.Retention(self.ctl, db)
        runs = await r.run_once(now=NOW)
        self.assertEqual(len(runs), 1)
        self.assertEqual(db.runs[0][1]["mode"], "report")
        self.assertEqual(self.deletes(), [])
        db.pol = [(TID, 30, True)]
        await r.run_once(now=NOW)
        self.assertEqual(db.runs[1][1]["mode"], "purge")
        self.assertEqual(len(self.deletes()), 1)

    async def test_command(self):
        db = RetDb()
        r = vr.Retention(self.ctl, db)
        rep = await r.command(TID, {})
        self.assertTrue(rep["ok"])
        self.assertEqual(rep["run"]["mode"], "report")
        self.assertIsInstance(rep["run"]["started_at"], str)
        rep = await r.command(OTHER, {})
        self.assertEqual(rep, {"ok": False, "code": "no_policy", "message": "this company has no voicemail policy"})

    async def test_no_database(self):
        db = RetDb()
        db.on = False
        self.assertEqual(await vr.Retention(self.ctl, db).run_once(), [])

    async def test_delete_failure_counted(self):
        async def api(cmd):
            self.esl.cmds.append(cmd)
            return "-ERR can't find user or profile.\n"
        self.esl.api = api
        run = await vr.Retention(self.ctl, RetDb(purge=True)).run_tenant(TID, 30, True, NOW)
        self.assertEqual((run["deleted"], run["errors"]), (0, 1))

    async def test_wired_into_control(self):
        self.assertIsInstance(self.ctl.vmr, vr.Retention)
        self.assertIs(self.ctl.vmr.db.base, self.ctl.fc.db)


if __name__ == "__main__":
    unittest.main()
