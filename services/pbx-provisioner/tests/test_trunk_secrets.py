"""Trunk passwords stored encrypted (trunksecrets.py, migration 168): opened for the gateway files, brought into the
wanted form, and never the reason a working trunk loses its gateway. Fake cursor; no database, no FreeSWITCH."""
import base64
import logging
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import trunksecrets as ts  # noqa: E402

TENANT = "aaaaaaaa-0000-4000-8000-000000000001"
TRUNK = "bbbbbbbb-0000-4000-8000-000000000002"
OTHER = "bbbbbbbb-0000-4000-8000-000000000003"
# The same line is in services/web-admin/server/test/at-rest.test.ts.
VECTOR = "zcsec1:t1:AwMDAwMDAwMDAwMDFDt__kZc7RyTOpNlh_sRfPI23i_j7Tvcik4rirGb0U8"
LOG = logging.getLogger("test")
LOG.addHandler(logging.NullHandler())
LOG.propagate = False


def keys(*spec):
    return ts.Keys(",".join(f"{kid}:{base64.b64encode(bytes([b]) * 32).decode()}" for kid, b in spec))


class Cursor:
    def __init__(self, rows):
        self.rows, self.calls = rows, []

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def cursor(self):
        return self

    def execute(self, sql, args=None):
        if args:
            self.calls.append(args)
            trunk, old, new = args
            hit = [r for r in self.rows if r[0] == trunk and r[2] == old]
            self.rows = [(t, n, new) if (t, n, p) in hit else (t, n, p) for t, n, p in self.rows]
            self.found = bool(hit)

    def fetchall(self):
        return list(self.rows)

    def fetchone(self):
        return (self.found,)


class TrunkSecrets(unittest.TestCase):
    def test_a_password_sealed_by_the_console_opens(self):
        self.assertEqual(ts.unseal(VECTOR, TENANT, TRUNK, keys(("t1", 8))), "s3cret! كلمة")
        self.assertEqual(ts.seal("s3cret! كلمة", TENANT, TRUNK, keys(("t1", 8)), nonce=b"\3" * 12), VECTOR)

    def test_a_plain_password_stays_usable(self):
        self.assertEqual(ts.unseal("s3cret!", TENANT, TRUNK, ts.Keys("")), "s3cret!")

    def test_on_then_a_new_key_then_back(self):
        db = Cursor([(TRUNK, TENANT, "one"), (OTHER, TENANT, "two")])
        for ring, mode, prefix in ((keys(("k1", 1)), "off", "one"), (keys(("k1", 1)), "on", "zcsec1:k1:"),
                                   (keys(("k2", 2), ("k1", 1)), "on", "zcsec1:k2:"), (keys(("k2", 2)), "decrypt", "one")):
            plain, locked, changes = ts.read(db, ring, mode, LOG)
            self.assertEqual((plain, locked), ({TRUNK: "one", OTHER: "two"}, set()))
            ts.store(db, changes, LOG)
            self.assertTrue(db.rows[0][2].startswith(prefix), (mode, db.rows[0][2]))
            self.assertEqual(ts.read(db, ring, mode, LOG)[2], [], "settled")
        self.assertEqual([r[2] for r in db.rows], ["one", "two"])

    def test_a_password_that_cannot_be_opened_is_reported_and_left_alone(self):
        sealed = ts.seal("one", TENANT, TRUNK, keys(("k1", 1)))
        for stored, ring in ((sealed, ts.Keys("")), (sealed, keys(("k1", 9))), (sealed[:-4], keys(("k1", 1))), ("zcsec1:k1:%", keys(("k1", 1)))):
            db = Cursor([(TRUNK, TENANT, stored), (OTHER, TENANT, "two")])
            for mode in ts.MODES:
                plain, locked, changes = ts.read(db, ring, mode, LOG)
                self.assertEqual((plain, locked), ({OTHER: "two"}, {TRUNK}))
                self.assertNotIn(TRUNK, [c[0] for c in changes])
        # A value copied to another trunk does not open there.
        with self.assertRaises(ts.Locked):
            ts.unseal(sealed, TENANT, OTHER, keys(("k1", 1)))

    def test_a_password_changed_in_between_wins(self):
        db = Cursor([(TRUNK, TENANT, "one")])
        _, _, changes = ts.read(db, keys(("k1", 1)), "on", LOG)
        db.rows = [(TRUNK, TENANT, "new")]
        ts.store(db, changes, LOG)
        self.assertEqual(db.rows, [(TRUNK, TENANT, "new")])

    def test_keys_are_checked_at_start(self):
        for bad in ("x", "k1:c2hvcnQ=", "k 1:" + "A" * 43 + "=", ",".join(["k1:" + "A" * 43 + "="] * 2)):
            with self.assertRaises(ValueError):
                ts.Keys(bad)


if __name__ == "__main__":
    unittest.main()
