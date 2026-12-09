"""Post-call CSAT (csat.py + the hooks in ivr.py) on synthetic calls: the IVR 8252 survey flow from
fixtures/csat-8252-flow.json (intro, rating 1-5 input, solved 1=yes 2=no menu, 5 s timeout, 2 retries,
goodbye), a fake event socket for the caller and a fake database. No FreeSWITCH, NATS or network.

The last class runs the same calls against a real Postgres with migrations 044-054 applied when
ZC_TEST_PG (a libpq conninfo for an admin role) is set: loopback only, synthetic tenant, cleaned up.
"""
import asyncio
import json
import logging
import os
import sys
import tempfile
import unittest
import uuid
from pathlib import Path

sys.path.insert(0, os.path.dirname(__file__))
import test_ivr  # noqa: E402  (sets ZEN_DIR to a temp dir before ivr is imported)
import csat  # noqa: E402
import ivr  # noqa: E402

TID, CALL, DOM = test_ivr.TID, test_ivr.CALL, test_ivr.DOM
SURVEY = "44444444-4444-4444-8444-444444444444"
FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "csat-8252-flow.json").read_text())
QUESTIONS = [{"node": "rating", "tag": "rating"}, {"node": "solved", "tag": "solved"}]
CUSTOMER = "+971500000001"


def write_survey(defn=FIXTURE, flow=SURVEY):
    d = ivr.FLOW_DIR
    d.mkdir(parents=True, exist_ok=True)
    (d / f"{flow}.json").write_text(json.dumps({"tenant_id": TID, "flow_id": flow, "version": 2, "definition": defn}))
    ivr._flows.clear()


class FakeStore:
    """csat_survey_for / csat_record / csat_close_stale with the 054 semantics that matter here."""

    def __init__(self, cfg=None, down=False, refuse=False):
        self.on = True
        self.cfg = cfg
        self.down, self.refuse = down, refuse
        self.writes = []      # (tenant, flow, call, doc) in order
        self.rows = {}        # (tenant, flow, call) -> doc (final kept)

    def survey_for(self, tid, flow_id):
        if self.down:
            raise ConnectionError("db down")
        return self.cfg

    def record(self, tid, flow_id, call_id, doc):
        if self.down:
            raise ConnectionError("db down")
        if self.refuse:
            raise csat.Permanent("CheckViolation")
        if not self.cfg:
            return "disabled"
        key = (tid, flow_id, call_id)
        if self.rows.get(key, {}).get("status") in ("completed", "abandoned"):
            return "final_kept"
        self.writes.append((tid, flow_id, call_id, doc))
        self.rows[key] = doc
        return "stored"

    def close_stale(self):
        return 0


class HangupCtl(test_ivr.FakeCtl):
    """"HANGUP" in the key script: the caller hangs up during that read."""

    async def execute(self, u, name, arg=""):
        if name == "read" and self.keys and self.keys[0] == "HANGUP":
            self.apps.append((name, arg))
            return None
        return await super().execute(u, name, arg)


def call(keys, store, extra=None, spool=None, ctl_cls=HangupCtl, call_record=None, flow=SURVEY):
    """Start the survey the way the dial plan does after an agent transferred the caller to "calleva"."""
    async def go():
        ctl = ctl_cls(keys, users=("1001", "1002"))
        if call_record is not None:
            ctl.calls = {CALL: call_record}
        rt = test_ivr.FakeRuntime(ctl)
        rt.csat = csat.Csat(store, spool)
        e = {"Unique-ID": CALL, "variable_zc_tenant_id": TID, "variable_zc_ivr_flow": flow,
             "variable_zc_ivr_number": "8252", "variable_zc_csat_alias": "calleva",
             "Caller-Caller-ID-Number": CUSTOMER, "Call-Direction": "inbound",
             "variable_sip_h_Referred-By": "<sip:1001@acme.local>", "Answer-State": "answered", **(extra or {})}
        rt.start(e)
        task, sess = rt.runs[CALL]
        await task
        if rt.csat.loop_task:
            rt.csat.loop_task.cancel()
        return ctl, sess, rt
    return asyncio.run(go())


def answers(doc):
    return [(a["tag"], a["value"]) for a in doc["answers"]]


class Party(unittest.TestCase):
    def test_inbound_caller_and_blind_transfer_by_refer(self):
        e = {"Call-Direction": "inbound", "Caller-Caller-ID-Number": CUSTOMER,
             "variable_sip_h_Referred-By": '"Agent One" <sip:1001@acme.local;transport=tls>'}
        self.assertEqual(csat.party(e), (CUSTOMER, "1001"))

    def test_console_transfer_names_the_agent_first(self):
        e = {"Caller-Caller-ID-Number": CUSTOMER, "variable_zc_csat_xfer_ext": "1002",
             "variable_sip_h_Referred-By": "<sip:1001@acme.local>"}
        self.assertEqual(csat.party(e)[1], "1002")

    def test_last_bridged_extension_when_no_refer(self):
        rec = type("C", (), {"extensions": ["1001", "1002"]})()
        self.assertEqual(csat.party({"Caller-Caller-ID-Number": CUSTOMER}, rec), (CUSTOMER, "1002"))

    def test_agent_called_the_customer(self):
        # the customer's leg was placed by the phone system: the customer is the called party
        e = {"Call-Direction": "outbound", "Caller-Caller-ID-Number": "+97140000000", "variable_sip_to_user": "+971500000007",
             "Caller-Destination-Number": "zc_ivr", "variable_sip_h_Referred-By": "<sip:1002@acme.local>"}
        self.assertEqual(csat.party(e), ("+971500000007", "1002"))

    def test_unknown_or_bad_values_stay_empty(self):
        e = {"Caller-Caller-ID-Number": "anonymous", "variable_sip_h_Referred-By": "<sip:bob@example.com>",
             "variable_zc_csat_xfer_ext": "12; DROP"}
        self.assertEqual(csat.party(e), (None, None))

    def test_not_a_user_of_the_company_and_not_the_caller(self):
        e = {"Caller-Caller-ID-Number": "1003", "variable_sip_h_Referred-By": "<sip:1003@acme.local>",
             "variable_zc_caller_ext": "1009"}
        self.assertEqual(csat.party(e, is_user=lambda x: x in ("1001",)), ("1003", None))


class Survey(unittest.TestCase):
    def setUp(self):
        write_survey()
        self.cfg = {"flow_id": SURVEY, "campaign_slug": "post-call-csat", "transfer_alias": "calleva",
                    "questions": QUESTIONS, "store_abandoned": True}

    def test_completed_survey(self):
        st = FakeStore(self.cfg)
        ctl, s, _ = call(["4", "1"], st)
        self.assertEqual(s.outcome, "hangup")
        docs = [w[3] for w in st.writes]
        self.assertEqual([d["status"] for d in docs], ["in_progress", "in_progress", "completed"])
        final = docs[-1]
        self.assertEqual(answers(final), [("rating", "4"), ("solved", "1")])
        self.assertEqual((final["end_reason"], final["ivr_number"], final["transfer_alias"], final["caller_number"],
                          final["transferring_extension"], final["flow_version"]),
                         ("finished", "8252", "calleva", CUSTOMER, "1001", 2))
        self.assertIn("ended_at", final)
        self.assertNotIn("ended_at", docs[0])
        # 5 s timeout, one key per question
        reads = [a for n, a in ctl.apps if n == "read"]
        self.assertTrue(all(" 5000 " in a for a in reads), reads)

    def test_partial_answers_after_no_input_on_the_rating(self):
        st = FakeStore(self.cfg)
        ctl, s, _ = call(["", "", "", "2"], st)  # silent 3 times (2 retries), then "not solved"
        self.assertEqual(sum(1 for n, _ in ctl.apps if n == "read"), 4)
        final = st.writes[-1][3]
        self.assertEqual((final["status"], final["end_reason"], answers(final)), ("abandoned", "no_input", [("solved", "2")]))

    def test_invalid_rating_then_retry(self):
        st = FakeStore(self.cfg)
        call(["9", "5", "2"], st)
        final = st.writes[-1][3]
        self.assertEqual((final["status"], answers(final)), ("completed", [("rating", "5"), ("solved", "2")]))

    def test_invalid_three_times_on_solved(self):
        st = FakeStore(self.cfg)
        call(["3", "7", "8", "9"], st)
        final = st.writes[-1][3]
        self.assertEqual((final["status"], final["end_reason"], answers(final)), ("abandoned", "invalid", [("rating", "3")]))

    def test_caller_hangs_up_after_the_rating(self):
        st = FakeStore(self.cfg)
        call(["5", "HANGUP"], st)
        final = st.writes[-1][3]
        self.assertEqual((final["status"], final["end_reason"], answers(final)), ("abandoned", "caller_hangup", [("rating", "5")]))

    def test_caller_hangs_up_before_any_answer(self):
        st = FakeStore(self.cfg)
        call(["HANGUP"], st)
        self.assertEqual([w[3]["status"] for w in st.writes], ["abandoned"])
        self.assertEqual(st.writes[0][3]["answers"], [])

    def test_survey_switched_off_records_nothing(self):
        st = FakeStore(None)
        _, s, _ = call(["4", "1"], st)
        self.assertIsNone(s.survey)
        self.assertEqual(st.writes, [])

    def test_no_database_no_survey(self):
        st = FakeStore(self.cfg)
        st.on = False
        _, s, _ = call(["4", "1"], st)
        self.assertIsNone(s.survey)

    def test_transferring_extension_from_the_call_record(self):
        st = FakeStore(self.cfg)
        rec = type("C", (), {"extensions": ["1002"]})()
        call(["4", "1"], st, extra={"variable_sip_h_Referred-By": ""}, call_record=rec)
        self.assertEqual(st.writes[-1][3]["transferring_extension"], "1002")

    def test_auto_questions_and_sensitive_nodes(self):
        defn = json.loads(json.dumps(FIXTURE))
        for n in defn["nodes"]:
            if n["id"] == "solved":
                n["sensitive"] = True  # e.g. a PIN: never recorded
        write_survey(defn)
        st = FakeStore({**self.cfg, "questions": []})
        call(["4", "1"], st)
        final = st.writes[-1][3]
        self.assertEqual((final["status"], answers(final)), ("completed", [("rating", "4")]))

    def test_no_caller_number_or_keys_in_logs(self):
        st = FakeStore(self.cfg)
        with self.assertLogs("pbx-control", level="DEBUG") as cm:
            call(["4", "1"], st)
        text = "\n".join(cm.output)
        self.assertNotIn(CUSTOMER, text)
        self.assertNotIn("value", text)  # no answers logged

    def test_database_down_keeps_the_run_and_writes_it_later(self):
        spool = tempfile.mkdtemp(prefix="zc-csat-spool-")
        st = FakeStore(self.cfg)
        c = csat.Csat(st, spool)
        asyncio.run(c.config(TID, SURVEY))  # settings known before the outage
        st.down = True

        async def go():
            ctl = HangupCtl(["4", "1"], users=("1001",))
            rt = test_ivr.FakeRuntime(ctl)
            rt.csat = c
            rt.start({"Unique-ID": CALL, "variable_zc_tenant_id": TID, "variable_zc_ivr_flow": SURVEY,
                      "variable_zc_ivr_number": "8252", "Caller-Caller-ID-Number": CUSTOMER, "Answer-State": "answered"})
            await rt.runs[CALL][0]
            c.loop_task.cancel()
        asyncio.run(go())
        files = list(Path(spool).glob("*.json"))
        self.assertEqual(len(files), 1)  # one file per run: the newest state
        self.assertEqual(json.loads(files[0].read_text())["doc"]["status"], "completed")
        st.down = False
        self.assertEqual(asyncio.run(c.flush()), 1)
        self.assertEqual(list(Path(spool).glob("*.json")), [])
        self.assertEqual(answers(st.writes[-1][3]), [("rating", "4"), ("solved", "1")])
        # a fresh process (restart) finds nothing left
        self.assertEqual(asyncio.run(csat.Csat(st, spool).flush()), 0)

    def test_refused_document_is_dropped_not_retried(self):
        spool = tempfile.mkdtemp(prefix="zc-csat-spool-")
        st = FakeStore(self.cfg, refuse=True)
        call(["4", "1"], st, spool=spool)
        self.assertEqual(list(Path(spool).glob("*.json")), [])

    def test_ended_event_still_published_when_csat_fails(self):
        st = FakeStore(self.cfg)

        def boom(*a):
            raise RuntimeError("x")
        st.record = boom
        _, s, rt = call(["4", "1"], st)
        self.assertIn("ended", [k for k, _ in rt.events])


@unittest.skipUnless(os.environ.get("ZC_TEST_PG"), "set ZC_TEST_PG to an admin conninfo of a loopback Postgres with migrations applied")
class RealDatabase(unittest.TestCase):
    """csat_survey_for / csat_record through csat.Store as zen_pbx_provisioner on a loopback Postgres."""

    @classmethod
    def setUpClass(cls):
        import psycopg
        cls.admin = psycopg.connect(os.environ["ZC_TEST_PG"], autocommit=True)
        cls.tid, cls.flow = str(uuid.uuid4()), str(uuid.uuid4())
        pw = uuid.uuid4().hex
        with cls.admin.cursor() as cur:
            cur.execute(f"ALTER ROLE zen_pbx_provisioner PASSWORD '{pw}'")
            cur.execute("INSERT INTO tenants (id, slug, name, sip_domain) VALUES (%s, %s, 'csat py test', %s)",
                        (cls.tid, f"zz-csat-py-{cls.tid[:8]}", f"zz-csat-py-{cls.tid[:8]}.test"))
            cur.execute("INSERT INTO ivr_flows (id, tenant_id, name, latest_version, created_by) "
                        "VALUES (%s, %s, 'survey', 1, 'test')", (cls.flow, cls.tid))
            cur.execute("INSERT INTO ivr_flow_versions (tenant_id, flow_id, version, definition, validation_ok, created_by) "
                        "VALUES (%s, %s, 1, %s::jsonb, true, 'test')", (cls.tid, cls.flow, json.dumps(FIXTURE)))
            cur.execute("UPDATE ivr_flows SET published_version = 1, published_at = now() WHERE id = %s", (cls.flow,))
            cur.execute("INSERT INTO csat_surveys (tenant_id, flow_id, enabled, transfer_alias, questions) VALUES (%s, %s, true, 'calleva', %s::jsonb)",
                        (cls.tid, cls.flow, json.dumps(QUESTIONS)))
        info = psycopg.conninfo.conninfo_to_dict(os.environ["ZC_TEST_PG"])
        os.environ.update({"PGHOST": str(info.get("host", "127.0.0.1")), "PGPORT": str(info.get("port", "5432")),
                           "PGDATABASE": str(info.get("dbname", "zenconnect")), "PGUSER": "zen_pbx_provisioner", "PGPASSWORD": pw})

    @classmethod
    def tearDownClass(cls):
        with cls.admin.cursor() as cur:
            cur.execute("DELETE FROM tenants WHERE id = %s", (cls.tid,))
        cls.admin.close()
        os.environ.pop("PGPASSWORD", None)

    def rows(self):
        with self.admin.cursor() as cur:
            cur.execute("SELECT status, end_reason, answers, caller_number, transferring_extension, ivr_number, transfer_alias, campaign_slug "
                        "FROM csat_responses WHERE tenant_id = %s ORDER BY started_at", (self.tid,))
            return cur.fetchall()

    def test_real_store_completed_and_abandoned(self):
        write_flow = {"tenant_id": self.tid, "flow_id": self.flow, "version": 1, "definition": FIXTURE}
        ivr.FLOW_DIR.mkdir(parents=True, exist_ok=True)
        (ivr.FLOW_DIR / f"{self.flow}.json").write_text(json.dumps(write_flow))
        ivr._flows.clear()
        store = csat.Store()
        self.assertTrue(store.on)
        for keys, call_id in ((["4", "1"], str(uuid.uuid4())), (["2", "HANGUP"], str(uuid.uuid4()))):
            async def go(keys=keys, call_id=call_id):
                ctl = HangupCtl(keys, users=("1001",))
                ctl.domain = lambda t: DOM
                rt = test_ivr.FakeRuntime(ctl)
                rt.csat = csat.Csat(store)
                rt.start({"Unique-ID": call_id, "variable_zc_tenant_id": self.tid, "variable_zc_ivr_flow": self.flow,
                          "variable_zc_ivr_number": "8252", "variable_zc_csat_alias": "calleva",
                          "Caller-Caller-ID-Number": CUSTOMER, "variable_sip_h_Referred-By": "<sip:1001@x.test>",
                          "Answer-State": "answered"})
                await rt.runs[call_id][0]
                if rt.csat.loop_task:
                    rt.csat.loop_task.cancel()
            asyncio.run(go())
        got = self.rows()
        self.assertEqual(len(got), 2)
        done, gone = got
        self.assertEqual(done[:2], ("completed", "finished"))
        self.assertEqual(done[2], [{"tag": "rating", "value": "4"}, {"tag": "solved", "value": "1"}])
        self.assertEqual(done[3:], (CUSTOMER, "1001", "8252", "calleva", "post-call-csat"))
        self.assertEqual(gone[:3], ("abandoned", "caller_hangup", [{"tag": "rating", "value": "2"}]))


if __name__ == "__main__":
    logging.basicConfig(level=logging.WARNING)
    unittest.main()
