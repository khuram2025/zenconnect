"""The worker with a stand-in database: what it reads, what it leaves in the files, what it never does twice."""
import contextlib
import errno
import os
import tempfile
import threading
import unittest
import uuid

import cdr_recovery as cr

COLS = "tenant_id,call_uuid,caller_id_number,start_stamp,answer_stamp,duration,mos,hangup_cause"
TENANT = "11111111-1111-4111-8111-111111111111"


def statement(call=None, tenant=f"'{TENANT}'", number="'1001'", cause="NORMAL_CLEARING"):
    return (f"INSERT INTO cdrs ({COLS}) VALUES ({tenant},'{call or uuid.uuid4()}',{number},'2026-12-22 07:12:39',null,12,4.50,"
            f"'{cause}');\n").encode()


class FakeDatabase:
    def __init__(self):
        self.rows, self.down, self.bad = {}, False, {}

    def recover(self, row):
        if self.down:
            raise cr.Trouble("08006")
        if row["call_uuid"] in self.bad:
            return self.bad[row["call_uuid"]]
        if row["call_uuid"] in self.rows:
            return "present"
        self.rows[row["call_uuid"]] = row
        return "loaded"

    def close(self):
        pass


class Parse(unittest.TestCase):
    def test_values(self):
        row = cr.parse(statement("c1", number="'O''''Brien, \\ (x); '").decode())
        self.assertEqual(row, {"tenant_id": TENANT, "call_uuid": "c1", "caller_id_number": "O''Brien, \\ (x); ", "start_stamp": "2026-12-22 07:12:39",
                               "answer_stamp": None, "duration": "12", "mos": "4.50", "hangup_cause": "NORMAL_CLEARING"})

    def test_anything_else_is_refused(self):
        good = statement("c1").decode()
        for bad in ("", "DROP TABLE cdrs;", good.replace("cdrs", "tenants"), good.replace("null", "now()"), good.replace("12,", "12,13,"),
                    good.replace("'1001'", "'10'01'"), good + good, good.replace(");", "); DELETE FROM cdrs;"), good.replace("duration", "mos"),
                    good.replace("null,", ",")):
            self.assertIsNone(cr.parse(bad), bad)


class Files(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir, self.db, self.now = tmp.name, FakeDatabase(), 1_800_000_000.0
        self.w = self.worker()

    def worker(self):
        return cr.Recovery(self.dir, self.db, lambda: self.now)

    def path(self, name=cr.ACTIVE):
        return os.path.join(self.dir, name)

    def write(self, data, name=cr.ACTIVE):
        with open(self.path(name), "ab") as f:
            f.write(data)

    def data(self, name=cr.ACTIVE):
        with open(self.path(name), "rb") as f:
            return f.read().strip(b"\0")

    def rounds(self, n=2, w=None):
        for _ in range(n):
            (w or self.w).round()

    def test_rows_wait_one_round_then_go_and_leave_no_numbers(self):
        self.write(statement("a") + statement("b"))
        self.w.round()
        self.assertEqual(self.db.rows, {})
        self.w.round()
        self.assertEqual(list(self.db.rows), ["a", "b"])
        self.assertEqual(self.data(), b"")
        self.assertEqual(self.w.state["waiting_bytes"], 0)

    def test_file_open_in_freeswitch_keeps_working(self):
        fd = os.open(self.path(), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            for call in ("a", "b", "c"):
                os.write(fd, statement(call))
                self.rounds()
                self.assertEqual(self.db.rows.keys() >= {call}, True)
            self.assertEqual(os.fstat(fd).st_ino, os.stat(self.path()).st_ino)
        finally:
            os.close(fd)

    def test_rows_written_while_reading_are_never_lost(self):
        calls, fd = [f"c{i}" for i in range(3000)], os.open(self.path(), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)

        def write():
            for c in calls:
                os.write(fd, statement(c))
        t = threading.Thread(target=write)
        t.start()
        while t.is_alive():
            self.w.round()
        self.rounds(3)
        os.close(fd)
        self.assertEqual(list(self.db.rows), calls)
        self.assertEqual(self.data(), b"")

    def test_half_a_line_waits_for_its_end(self):
        whole = statement("a")
        self.write(whole[:50])
        self.rounds(4)
        self.assertEqual(self.data(), whole[:50])
        self.write(whole[50:])
        self.rounds()
        self.assertEqual(list(self.db.rows), ["a"])

    def test_database_down_and_back(self):
        self.write(statement("a") + statement("b"))
        self.db.down = True
        self.rounds(5)
        self.assertEqual((self.data().count(b"INSERT"), self.w.state["trouble"]), (2, "08006"))
        self.assertGreater(self.w.state["waiting_bytes"], 0)
        self.db.down = False
        self.w.round()
        self.assertEqual((list(self.db.rows), self.w.state["trouble"], self.data()), (["a", "b"], None, b""))

    def test_database_goes_away_in_the_middle(self):
        self.write(b"".join(statement(c) for c in "abcd"))
        recover, seen = self.db.recover, []

        def once(row):
            if len(seen) == 2:
                raise cr.Trouble("57P01")
            seen.append(row["call_uuid"])
            return recover(row)
        self.db.recover = once
        self.rounds()
        self.assertEqual((seen, self.data().count(b"INSERT")), (["a", "b"], 2))
        self.db.recover = recover
        self.w.round()
        self.assertEqual(list(self.db.rows), list("abcd"))

    def test_restart_goes_on_where_it_stopped(self):
        self.write(statement("a"))
        self.rounds()
        self.db.rows.clear()                      # would be loaded again if the worker read it again
        self.write(statement("b"))
        self.rounds(w=self.worker())
        self.assertEqual(list(self.db.rows), ["b"])

    def test_one_bad_row_does_not_stop_the_rest(self):
        self.db.bad["x"] = "23503"
        self.write(statement("a") + statement("x") + b"no statement\n" + statement("b"))
        self.rounds()
        self.assertEqual(list(self.db.rows), ["a", "b"])
        self.assertEqual((self.data(), self.w.state["rejected"]), (b"", 2))
        self.assertEqual(os.stat(os.path.join(self.w.rejected, cr.ACTIVE)).st_mode & 0o777, 0o600)

    def test_rejected_rows_are_tried_again_daily_and_deleted_in_the_end(self):
        self.db.bad.update(x="23503", y="22003")
        self.write(statement("x") + statement("y"))
        self.rounds()
        self.db.bad.pop("x")
        self.rounds()
        self.assertEqual(self.w.state["rejected"], 2)      # not every round
        self.now += cr.RETRY_S + 1
        self.w.round()
        self.assertEqual((list(self.db.rows), self.w.state["rejected"]), (["x"], 1))
        self.now += cr.KEEP_S
        self.w.round()
        self.assertEqual(self.w.state["rejected"], 0)
        self.assertEqual(os.listdir(self.w.rejected), [])

    def test_database_down_during_the_daily_retry_loses_nothing(self):
        self.db.bad.update(x="23503", y="23503")
        self.write(statement("x") + statement("y"))
        self.rounds()
        self.db.bad.clear()
        self.db.down = True
        self.now += cr.KEEP_S + cr.RETRY_S
        self.rounds()
        self.assertEqual(self.w.state["rejected"], 2)
        self.db.down = False
        self.w.round()
        self.assertEqual((sorted(self.db.rows), self.w.state["rejected"]), (["x", "y"], 0))

    def test_rows_without_a_company_are_counted_and_removed(self):
        self.write(statement("a", tenant="null", cause="LOSE_RACE") + statement("b", tenant="''") + statement("c"))
        with self.assertLogs(cr.log, "INFO") as logs:
            self.rounds()
        self.assertEqual((list(self.db.rows), self.data(), self.w.state["rejected"]), (["c"], b"", 0))
        self.assertIn("no company (LOSE_RACE) 1", logs.output[0])
        self.assertNotIn("1001", "".join(logs.output))

    def test_bytes_that_are_not_text_do_not_cost_the_call(self):
        self.write(statement("a").replace(b"1001", b"10\xff1"))
        self.rounds()
        self.assertEqual(self.db.rows["a"]["caller_id_number"], "10\N{REPLACEMENT CHARACTER}1")

    def test_other_files_are_loaded_and_deleted(self):
        self.write(statement("a"), cr.ACTIVE + ".2026-12-22-07-40-37")
        self.write(statement("a") + statement("b").rstrip(b"\n"), cr.ACTIVE + ".rescued-1")    # no newline at its end
        self.write(b"", cr.ACTIVE + ".empty")
        self.write(b"mine", "notes.txt")
        self.rounds(4)
        self.assertEqual(sorted(self.db.rows), ["a", "b"])
        self.assertEqual(os.listdir(self.dir), ["notes.txt"])

    def test_links_are_not_followed(self):
        self.write(statement("a"), "elsewhere")
        os.symlink(self.path("elsewhere"), self.path(cr.ACTIVE + ".x"))
        self.write(statement("b"))
        with self.assertLogs(cr.log, "ERROR"):
            self.rounds()
        self.assertEqual(list(self.db.rows), ["b"])

    def test_no_holes_on_this_file_system(self):
        real, cr._libc = cr._libc, type("NoHoles", (), {"fallocate": staticmethod(lambda *a: -1)})
        self.addCleanup(setattr, cr, "_libc", real)
        self.write(statement("a") + statement("b"))
        self.rounds()
        self.write(statement("c"))
        self.rounds(w=self.worker())
        self.assertEqual((list(self.db.rows), self.data()), (["a", "b", "c"], b""))

    def lseek_fails(self, code):
        def lseek(fd, at, whence):
            if whence == os.SEEK_DATA:
                raise OSError(code, os.strerror(code))
            return real(fd, at, whence)
        real, os.lseek = os.lseek, lseek
        self.addCleanup(setattr, os, "lseek", real)

    def test_file_system_that_cannot_find_holes(self):
        self.lseek_fails(errno.EINVAL)
        self.write(statement("a"))
        self.write(statement("r"), cr.ACTIVE + ".rescued-1")
        self.rounds()
        self.assertEqual((sorted(self.db.rows), self.data()), (["a", "r"], b""))
        self.db.rows.clear()
        self.write(statement("b"))                # after a hole
        self.rounds(w=self.worker())
        self.assertEqual((list(self.db.rows), os.listdir(self.dir)), (["b"], [cr.ACTIVE]))

    def test_rescued_file_is_not_deleted_unread(self):
        self.lseek_fails(errno.EINVAL)
        self.db.down = True
        self.write(statement("r"), cr.ACTIVE + ".rescued-1")
        self.rounds(4)
        self.assertEqual(self.data(cr.ACTIVE + ".rescued-1"), statement("r"))
        self.assertGreater(self.w.state["waiting_bytes"], 0)

    def test_space_is_given_back(self):
        self.write(b"".join(statement() for _ in range(4000)))
        with contextlib.suppress(OSError):
            os.sync()
        before = os.stat(self.path()).st_blocks
        self.rounds()
        self.assertEqual(len(self.db.rows), 4000)
        self.assertLess(os.stat(self.path()).st_blocks, before / 10)


if __name__ == "__main__":
    unittest.main()
