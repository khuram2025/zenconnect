"""cdr_recover() (migration 152) and the worker on a loopback Postgres, as zen_cdr. Skipped unless ZC_TEST_PG (admin
conninfo, migrations applied) is set. Synthetic company, cleaned up."""
import os
import tempfile
import threading
import unittest
import uuid

import cdr_recovery as cr

PG = os.environ.get("ZC_TEST_PG")
COLS = ("tenant_id,call_uuid,sip_call_id,caller_id_number,destination_number,context,start_stamp,answer_stamp,end_stamp,duration,billsec,"
        "hangup_cause,read_codec,mos")


@unittest.skipUnless(PG, "set ZC_TEST_PG to an admin conninfo of a loopback Postgres with migrations applied")
class OnPostgres(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import psycopg
        cls.psycopg = psycopg
        cls.admin = psycopg.connect(PG, autocommit=True)
        cls.tid, pw = str(uuid.uuid4()), uuid.uuid4().hex
        cls.admin.execute(f"ALTER ROLE zen_cdr PASSWORD '{pw}'")
        name = f"zz-recovery-{cls.tid[:8]}"
        cls.admin.execute("INSERT INTO tenants (id, slug, name, sip_domain) VALUES (%s, %s, 'recovery test', %s)", (cls.tid, name, name + ".test"))
        info = cls.admin.info
        env = {"PGHOST": info.host, "PGPORT": str(info.port), "PGDATABASE": info.dbname, "PGUSER": "zen_cdr", "PGPASSWORD": pw}
        old = {k: os.environ.get(k) for k in env}
        os.environ.update(env)
        cls.addClassCleanup(lambda: [os.environ.pop(k) if v is None else os.environ.__setitem__(k, v) for k, v in old.items()])

    @classmethod
    def tearDownClass(cls):
        cls.admin.execute("DELETE FROM tenants WHERE id = %s", (cls.tid,))
        cls.admin.close()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path, self.w = os.path.join(tmp.name, cr.ACTIVE), cr.Recovery(tmp.name)
        self.addCleanup(self.w.db.close)

    def statement(self, call, tenant=None, number="1003", end="2026-12-22 07:13:39", mos="4.50"):
        return (f"INSERT INTO cdrs ({COLS}) VALUES ('{tenant or self.tid}','{call}','sip-1','{number}','1001','x','2026-12-22 07:12:39',null,"
                f"'{end}',60,55,'NORMAL_CLEARING','PCMA',{mos});\n")

    def write(self, *lines):
        with open(self.path, "a") as f:
            f.writelines(lines)

    def rows(self, call):
        return self.admin.execute("SELECT to_jsonb(c) - 'id' - 'inserted_at' FROM cdrs c WHERE call_uuid = %s", (call,)).fetchall()

    def test_the_same_row_as_the_live_insert(self):
        live, late = str(uuid.uuid4()), str(uuid.uuid4())
        with self.psycopg.connect(host=os.environ["PGHOST"], port=os.environ["PGPORT"], dbname=os.environ["PGDATABASE"], user="zen_cdr",
                                  password=os.environ["PGPASSWORD"], autocommit=True) as fs:
            fs.execute(self.statement(live, number="O''''B, \\n"))
        self.write(self.statement(late, number="O''''B, \\n"))
        self.w.round()
        self.w.round()
        a, b = self.rows(live)[0][0], self.rows(late)[0][0]
        self.assertEqual({**a, "call_uuid": late}, b)
        self.assertEqual(self.admin.execute("SELECT count(*) FROM call_charges WHERE call_uuid = ANY(%s)", ([live, late],)).fetchone()[0] % 2, 0)

    def test_never_twice(self):
        arrived, call = str(uuid.uuid4()), str(uuid.uuid4())
        self.admin.execute(self.statement(arrived))       # its INSERT arrived, only the answer was lost
        self.write(self.statement(arrived), *[self.statement(call)] * 3)
        for _ in range(3):
            self.w.round()
        self.write(self.statement(call))                  # and once more, from a rescued copy
        self.w.round()
        self.w.round()
        self.assertEqual((len(self.rows(arrived)), len(self.rows(call))), (1, 1))

    def test_never_twice_with_two_workers(self):
        calls = [str(uuid.uuid4()) for _ in range(200)]
        dbs = [cr.Database() for _ in range(4)]
        ts = [threading.Thread(target=lambda d=d: [d.recover(cr.parse(self.statement(c))) for c in calls]) for d in dbs]
        [t.start() for t in ts]
        [t.join() for t in ts]
        [d.close() for d in dbs]
        n = self.admin.execute("SELECT count(*), count(DISTINCT call_uuid) FROM cdrs WHERE call_uuid = ANY(%s)", (calls,)).fetchone()
        self.assertEqual(n, (200, 200))

    def test_bad_rows_do_not_stop_good_ones(self):
        good, bad = [str(uuid.uuid4()) for _ in range(2)], str(uuid.uuid4())
        self.write(self.statement(bad, tenant=str(uuid.uuid4())), self.statement(bad, end="yesterdayish"), self.statement(bad, mos="400"),
                   self.statement("no-uuid"), self.statement(good[0]).replace("mos)", "not_there)"), self.statement(good[1]))
        self.w.round()
        self.w.round()
        self.assertEqual((len(self.rows(good[1])), len(self.rows(bad)), self.w.state["rejected"], self.w.state["trouble"]), (1, 0, 5, None))

    def test_the_table_takes_no_rows_for_a_while(self):
        call = str(uuid.uuid4())
        self.write(self.statement(call))
        self.admin.execute("REVOKE INSERT ON cdrs FROM zen_cdr_recovery")
        try:
            for _ in range(3):
                self.w.round()
            self.assertEqual((self.rows(call), self.w.state["trouble"], self.w.state["rejected"]), ([], "42501", 0))
        finally:
            self.admin.execute("GRANT INSERT ON cdrs TO zen_cdr_recovery")
        self.w.round()
        self.assertEqual((len(self.rows(call)), self.w.state["trouble"]), (1, None))

    def test_the_phone_system_login_gets_nothing_else(self):
        with self.psycopg.connect(host=os.environ["PGHOST"], port=os.environ["PGPORT"], dbname=os.environ["PGDATABASE"], user="zen_cdr",
                                  password=os.environ["PGPASSWORD"], autocommit=True) as fs:
            for sql in ("SELECT count(*) FROM cdrs", "SET ROLE zen_cdr_recovery", "DELETE FROM cdrs"):
                with self.assertRaises(self.psycopg.errors.InsufficientPrivilege, msg=sql):
                    fs.execute(sql)


if __name__ == "__main__":
    unittest.main()
