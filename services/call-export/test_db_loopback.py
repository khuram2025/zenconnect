"""End to end on a loopback Postgres (migrations through 061 applied) with loopback collectors: a company switches the
3CX CDR export and the CSAT webhook on, calls and surveys are written the way the phone system writes them, and
one worker round as zen_call_export delivers them to 127.0.0.1. Skipped unless ZC_TEST_PG (admin conninfo) is set.
Synthetic tenant, cleaned up. No external network."""
import csv
import io
import os
import threading
import unittest
import uuid
from http.server import ThreadingHTTPServer

import call_export as ce
import test_loopback as tl

PG = os.environ.get("ZC_TEST_PG")


@unittest.skipUnless(PG, "set ZC_TEST_PG to an admin conninfo of a loopback Postgres with migrations applied")
class EndToEnd(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import psycopg
        cls.admin = psycopg.connect(PG, autocommit=True)
        cls.tid, cls.flow, cls.pw = str(uuid.uuid4()), str(uuid.uuid4()), uuid.uuid4().hex
        cls.worker_dsn = psycopg.conninfo.make_conninfo(PG, user="zen_call_export", password=cls.pw)
        cls.col = tl.Collector()
        cls.http = ThreadingHTTPServer(("127.0.0.1", 0), tl.Hook)
        cls.url = f"http://127.0.0.1:{cls.http.server_address[1]}/csat"
        threading.Thread(target=cls.http.serve_forever, daemon=True).start()
        q = cls.admin.execute
        q(f"ALTER ROLE zen_call_export PASSWORD '{cls.pw}'")
        q("INSERT INTO tenants (id, slug, name, sip_domain) VALUES (%s, %s, 'export test', %s)",
          (cls.tid, f"zz-export-{cls.tid[:8]}", f"zz-export-{cls.tid[:8]}.test"))
        dom = f"zz-export-{cls.tid[:8]}.test"
        q("INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name) VALUES "
          "(%s, '1001', %s, repeat('0', 32), repeat('0', 32), 'Agent One'), (%s, '1002', %s, repeat('0', 32), repeat('0', 32), 'Agent Two')",
          (cls.tid, dom, cls.tid, dom))
        q("INSERT INTO ivr_flows (id, tenant_id, name, latest_version, created_by) VALUES (%s, %s, 'csat', 0, 't')", (cls.flow, cls.tid))
        q("INSERT INTO cdr_export_settings (tenant_id, enabled, host, port, time_zone) VALUES (%s, true, '127.0.0.1', %s, 'Asia/Dubai')",
          (cls.tid, cls.col.port))
        q("INSERT INTO csat_surveys (tenant_id, flow_id, enabled, transfer_alias, webhook_enabled, webhook_url) "
          "VALUES (%s, %s, true, 'csat', true, %s)", (cls.tid, cls.flow, cls.url))

    @classmethod
    def tearDownClass(cls):
        cls.admin.execute("DELETE FROM tenants WHERE id = %s", (cls.tid,))
        cls.admin.execute("ALTER ROLE zen_call_export PASSWORD NULL")
        cls.admin.close()
        cls.col.close()
        cls.http.shutdown()
        cls.http.server_close()

    def test_cdr_line_reaches_the_collector(self):
        before = len(self.col.lines)
        call = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute("SET ROLE zen_cdr")
            cur.execute("INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, answer_stamp, end_stamp, "
                        "duration, billsec, hangup_cause, direction) VALUES (%s, %s, '1001', '1002', '2026-12-09 06:00:00+00', "
                        "'2026-12-09 06:00:04+00', '2026-12-09 06:01:10+00', 70, 66, 'NORMAL_CLEARING', 'internal')", (self.tid, call))
            cur.execute("RESET ROLE")
        db = ce.Db(self.worker_dsn)
        self.addCleanup(lambda: db.conn.close() if db.conn is not None else None)
        sock = ce.ActiveSocket([f"127.0.0.1:{self.col.port}"])
        sent, failed = ce.cdr_round(db, sock)
        sock.close_all()
        self.assertEqual((sent, failed), (1, 0))
        line = self.col.wait(before + 1)[-1]
        f = next(csv.reader(io.StringIO(line)))
        self.assertEqual(len(f), 27)
        self.assertEqual(f[1:11], [call, "00:01:06", "2026/12/09 10:00:00", "2026/12/09 10:00:04", "2026/12/09 10:01:10",
                                   "TerminatedBySrc", "Ext.1001", "Ext.1002", "1001", "1002"])
        self.assertEqual(f[23:26], ["Agent One", "Agent Two", "Agent Two"])
        self.assertEqual(self.admin.execute("SELECT sent_at IS NOT NULL FROM cdr_export_outbox WHERE tenant_id = %s", (self.tid,)).fetchone()[0], True)
        self.assertEqual(ce.cdr_round(db, sock), (0, 0))  # nothing left

    def test_queue_overflow_reaches_the_collector(self):
        before = len(self.col.lines)
        q = self.admin.execute
        call = str(uuid.uuid4())
        queue = q("INSERT INTO acd_queues (tenant_id,name,display_name,number) "
                  "VALUES (%s,'support','Support','8003') RETURNING id", (self.tid,)).fetchone()[0]
        q("INSERT INTO rpt_calls (tenant_id,call_id,destination_number,extensions,started_at) "
          "VALUES (%s,%s,'8003',ARRAY['1001','1002'],now())", (self.tid, call))
        q("INSERT INTO rpt_queue_legs (tenant_id,contact_id,call_id,queue_id,leg_started_at,contact_enqueued_at,outcome) "
          "VALUES (%s,gen_random_uuid(),%s,%s,now(),now(),'overflowed')", (self.tid, call, queue))
        q("INSERT INTO cdrs (tenant_id,call_uuid,caller_id_number,destination_number,start_stamp,answer_stamp,end_stamp,"
          "duration,billsec,hangup_cause,direction) VALUES (%s,%s,'1001','1002',now()-interval '310 seconds',"
          "now()-interval '310 seconds',now(),310,310,'NORMAL_CLEARING','internal')", (self.tid, call))
        db = ce.Db(self.worker_dsn)
        self.addCleanup(lambda: db.conn.close() if db.conn is not None else None)
        sock = ce.ActiveSocket([f"127.0.0.1:{self.col.port}"])
        try:
            self.assertEqual(ce.cdr_round(db, sock), (1, 0))
        finally:
            sock.close_all()
        row = next(csv.reader([self.col.wait(before + 1)[-1]]))
        self.assertEqual(len(row), 27)
        self.assertEqual(row[1], call)
        self.assertEqual(row[11:15], ["8003", "ReplacedDst", "Ext.1002", "1002"])
        self.assertEqual(row[19:23], ["Chain: Ext.1001;8003;Ext.1002;", "Extension", "Queue", "Extension"])

    def test_finished_survey_reaches_the_webhook(self):
        tl.Hook.got.clear()
        tl.Hook.status = 200
        call = str(uuid.uuid4())
        self.admin.execute(
            "SELECT csat_record(%s, %s, %s, %s::jsonb)",
            (self.tid, self.flow, call, '{"status":"completed","end_reason":"finished","ivr_number":"8250","transfer_alias":"csat",'
                                        '"caller_number":"+971500000001","transferring_extension":"1001",'
                                        '"answers":[{"tag":"rating","value":"4"},{"tag":"solved","value":"1"}],'
                                        '"started_at":"2026-12-09T10:00:00Z","ended_at":"2026-12-09T10:00:21Z"}'))
        db = ce.Db(self.worker_dsn)
        self.addCleanup(lambda: db.conn.close() if db.conn is not None else None)
        self.assertEqual(ce.csat_round(db, ce.Webhook([self.url])), (1, 0))
        import json
        doc = json.loads(tl.Hook.got[-1][2])
        self.assertEqual((doc["schema"], doc["call_id"], doc["campaign_slug"], doc["transferring_extension"], doc["answers"]),
                         ("zenconnect.csat/v1", call, "post-call-csat", "1001", [{"tag": "rating", "value": "4"}, {"tag": "solved", "value": "1"}]))
        self.assertEqual(self.admin.execute("SELECT count(*) FROM csat_webhook_outbox WHERE tenant_id = %s AND delivered_at IS NOT NULL",
                                            (self.tid,)).fetchone()[0], 1)


if __name__ == "__main__":
    unittest.main()
