"""3CX Active Socket CDR line (threecx_cdr.py) on synthetic facts: golden lines and invariants. No network."""
import csv
import io
import json
import unittest
from pathlib import Path

import threecx_cdr as t

FX = json.loads((Path(__file__).parent / "fixtures" / "cdr_facts.json").read_text())
SETTINGS = FX["settings"]


class Golden(unittest.TestCase):
    def test_fixture_lines(self):
        for c in FX["cases"]:
            with self.subTest(c["name"]):
                self.assertEqual(t.format_line(c["facts"], SETTINGS), c["line"] + "\r\n")

    def test_every_line_has_27_fields_in_3cx_order(self):
        self.assertEqual(len(t.FIELDS), 27)
        self.assertEqual(t.FIELDS[:3], ("historyid", "callid", "duration"))
        self.assertEqual(t.FIELDS[-1], "missed-queue-calls")
        for c in FX["cases"]:
            line = t.format_line(c["facts"], SETTINGS)
            self.assertTrue(line.endswith("\r\n"))
            self.assertEqual(line.count("\r\n"), 1)
            self.assertEqual(len(next(csv.reader(io.StringIO(line)))), 27)


class RouteHistory(unittest.TestCase):
    def test_ivr_agent_path(self):
        f = dict(from_no="1003", from_kind="extension", to_no="8013", to_kind="ivr",
                 final_ext="2443", queue_path=["8003", "8003", "8004", "8003"])
        self.assertEqual(t.fields(f, SETTINGS)[19], "Chain: Ext.1003;8013;8003;8004;8003;Ext.2443;")

    def test_overflow_path(self):
        f = dict(from_no="1003", from_kind="extension", to_no="8003", to_kind="queue",
                 final_ext="2632", queue_path=["8003"])
        self.assertEqual(t.fields(f, SETTINGS)[19], "Chain: Ext.1003;8003;Ext.2632;")

    def test_abandoned_queue(self):
        f = dict(from_no="1003", from_kind="extension", to_no="8013", to_kind="ivr",
                 queue_path=["8004"], answer="2026-12-01T00:00:00Z")
        self.assertEqual(t.fields(f, SETTINGS)[19], "Chain: Ext.1003;8013;8004;")


class Options(unittest.TestCase):
    def facts(self, i=0):
        return json.loads(json.dumps(FX["cases"][i]["facts"]))

    def test_lf_and_call_prefix(self):
        line = t.format_line(self.facts(), {**SETTINGS, "line_ending": "lf", "historyid_prefix": "Call "})
        self.assertTrue(line.startswith("Call 101,"))
        self.assertTrue(line.endswith(",\n") or line.endswith("\n"))
        self.assertNotIn("\r", line)

    def test_utc_when_no_or_unknown_zone(self):
        for tz in (None, "Mars/Base"):
            f = t.fields(self.facts(), {**SETTINGS, "time_zone": tz})
            self.assertEqual(f[3], "2026/12/09 06:00:00")

    def test_hostile_values_cannot_add_fields_or_lines(self):
        f = self.facts()
        for k in ("from_name", "to_name", "final_name", "bill_name", "billing_code", "trunk_name", "dial_no", "call_id"):
            f[k] = "a,b\r\nc\x00,d"
        f["missed_queue_extensions"] = ["1003,1004", "1005"]
        line = t.format_line(f, SETTINGS)
        self.assertEqual(line.count("\n"), 1)
        self.assertEqual(len(line.rstrip("\r\n").split(",")), 27)
        self.assertEqual(t.fields(f, SETTINGS)[26], "Ext.1005")

    def test_missing_facts_give_empty_fields(self):
        line = t.format_line({"cdr_id": 7, "start": "2026-12-09T00:00:00Z", "end": "2026-12-09T00:00:01Z"}, {})
        self.assertEqual(len(line.rstrip("\r\n").split(",")), 27)
        self.assertTrue(line.startswith("7,,,2026/12/09 00:00:00,,2026/12/09 00:00:01,"))

    def test_long_talk_time(self):
        f = self.facts()
        f["billsec"] = 3 * 3600 + 25 * 60 + 7
        self.assertEqual(t.fields(f, SETTINGS)[2], "03:25:07")


if __name__ == "__main__":
    unittest.main()
