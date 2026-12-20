"""Unit tests for groups.py (departments, ring groups, paging) and its place in render.dialplan_xml."""
import datetime as dt
import os
import re
import sys
import unittest
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import groups  # noqa: E402
import render  # noqa: E402

DOM = "acme.local"
SALES = "11111111-2222-3333-4444-555555555555"
OFFICE = {"timezone": "Asia/Riyadh", "weekly": [{"days": ["sun", "mon", "tue", "wed", "thu"], "open": "08:30", "close": "17:00"}],
          "holidays": [{"name": "National Day", "date": "2026-09-23", "recurring": "yearly"},
                       {"name": "Eid", "date": "2026-03-20", "end_date": "2026-03-22", "hours": [{"open": "10:00", "close": "12:00"}]}],
          "override": None}


def tenant():
    t = {"id": "t1", "slug": "acme", "sip_domain": DOM,
         "extensions": [{"ext": e, "name": e, "record_calls": False} for e in ("1000", "1001", "1002", "1003")]}
    depts = {SALES: {"id": SALES, "name": "Sales", "parent_id": None, "hours_mode": "schedule", "schedule_id": "s1",
                     "operator_extension": "1000", "closed_dest": {"type": "voicemail", "value": "1000"},
                     "holiday_dest": {"type": "operator"}, "pickup_enabled": True, "record_calls": True}}
    rgs = [{"id": "g1", "department_id": SALES, "name": "Sales line", "number": "6200", "strategy": "round_robin",
            "ring_seconds": 15, "rounds": 1, "caller_id_prefix": "Sales: ", "ringback": "music", "hours_mode": "department",
            "schedule_id": None, "no_answer_dest": {"type": "voicemail", "value": "1000"}, "closed_dest": None,
            "holiday_dest": None, "enabled": True},
           {"id": "g2", "department_id": None, "name": "All", "number": "6201", "strategy": "ring_all", "ring_seconds": 20,
            "rounds": 1, "caller_id_prefix": None, "ringback": "ring", "hours_mode": "always", "schedule_id": None,
            "no_answer_dest": None, "closed_dest": None, "holiday_dest": None, "enabled": True}]
    rgm = {"g1": [{"ext": "1001"}, {"ext": "1002"}, {"external": "+966501234567"}], "g2": [{"ext": "1001"}, {"ext": "1003"}]}
    pgs = [{"id": "p1", "department_id": SALES, "name": "Floor", "number": "6300", "mode": "page", "allowed_callers": "department",
            "max_seconds": 60, "enabled": True}]
    groups.resolve(t, depts, [(SALES, "1001"), (SALES, "1002")], rgs, rgm, pgs, {"p1": ["1001", "1002", "1003"]},
                   {"s1": OFFICE}, dt.datetime(2026, 12, 6, tzinfo=dt.timezone.utc))
    return t


def match(rx, s):
    # FreeSWITCH uses PCRE; these regexes stay inside the common subset Python's re supports
    return re.search(rx, s) is not None


class TimeRegex(unittest.TestCase):
    def test_minute_ranges(self):
        rx = "^(?:" + groups.windows_re([("08:30", "17:00")]) + ")$"
        for hhmm, inside in (("0829", False), ("0830", True), ("0959", True), ("1659", True), ("1700", False), ("2359", False)):
            self.assertEqual(match(rx, hhmm), inside, hhmm)
        rx = "^(?:" + groups.windows_re([("22:15", "00:00"), ("00:00", "01:05")]) + ")$"
        for hhmm, inside in (("2214", False), ("2215", True), ("2359", True), ("0000", True), ("0104", True), ("0105", False)):
            self.assertEqual(match(rx, hhmm), inside, hhmm)

    def test_schedule_states(self):
        hol_open, hol, weekly = groups.schedule_regexes(OFFICE)

        def state(now):
            if hol_open and match(hol_open, now):
                return "open"
            if hol and match(hol, now):
                return "holiday"
            return "open" if weekly and match(weekly, now) else "closed"
        self.assertEqual(state("2026-12-06|Sun|1000"), "open")
        self.assertEqual(state("2026-12-06|Sun|0800"), "closed")
        self.assertEqual(state("2026-12-04|Fri|1000"), "closed")
        self.assertEqual(state("2027-09-23|Thu|1000"), "holiday")       # yearly
        self.assertEqual(state("2026-03-21|Sat|1100"), "open")          # holiday with hours
        self.assertEqual(state("2026-03-22|Sun|1300"), "holiday")
        self.assertEqual(state("2027-03-22|Mon|1300"), "open")          # not recurring

    def test_override(self):
        now = dt.datetime(2026, 12, 6, 12, tzinfo=dt.timezone.utc)
        self.assertEqual(groups.override_state({"mode": "closed"}, now), "closed")
        self.assertEqual(groups.override_state({"mode": "open", "until": "2026-12-06T13:00:00Z"}, now), "open")
        self.assertIsNone(groups.override_state({"mode": "open", "until": "2026-12-06T11:00:00Z"}, now))


class Dialplan(unittest.TestCase):
    def setUp(self):
        self.t = tenant()
        self.xml = render.dialplan_xml(self.t)
        self.root = ET.fromstring(self.xml)

    def ext(self, name):
        e = self.root.find(f".//extension[@name='{name}']")
        self.assertIsNotNone(e, name)
        return e

    def test_resolve(self):
        g = {x["number"]: x for x in self.t["db_ring_groups"]}
        self.assertEqual(g["6200"]["hours"]["timezone"], "Asia/Riyadh")
        self.assertEqual(g["6200"]["closed"], {"type": "voicemail", "value": "1000"})   # department's closed rule
        self.assertEqual(g["6200"]["holiday"], {"type": "extension", "value": "1000"})  # operator resolved
        self.assertIsNone(g["6201"]["hours"])
        self.assertEqual(self.t["paging_groups"][0]["callers"], ["1001", "1002"])

    def test_round_robin_rotates(self):
        e = self.ext("zc_ring_group_6200")
        bridges = [x.get("data") for x in e.iter("action") if x.get("application") == "bridge"]
        self.assertEqual(len(bridges), 3)
        firsts = [re.search(r"\? error/USER_BUSY : user/(\d+)|loopback/(\+?\d+)", b).group(0).replace("? error/USER_BUSY : ", "") for b in bridges]
        self.assertEqual(sorted(firsts), sorted(["user/1002", "loopback/+966501234567", "user/1001"]))
        self.assertTrue(all(f"pickup/zcd{SALES.replace('-', '')[:12]}@{DOM}" in b for b in bridges))
        self.assertIn("effective_caller_id_name=Sales: ${caller_id_name}", self.xml)
        closed = [c for c in e.findall("condition") if c.get("field") == "${zc_hours}" and "closed" in c.get("expression")][0]
        self.assertEqual(closed.find("action[@application='transfer']").get("data"), f"*991000 XML {DOM}")

    def test_hours_extension(self):
        e = self.ext("zc_rg_hours_6200")
        self.assertEqual(e.get("continue"), "true")
        self.assertIn("strftime_tz(Asia/Riyadh %Y-%m-%d|%a|%H%M)", ET.tostring(e, encoding="unicode"))

    def test_ring_all(self):
        b = [x.get("data") for x in self.ext("zc_ring_group_6201").iter("action") if x.get("application") == "bridge"][0]
        leg = lambda e: f"[leg_timeout=20]${{cond(${{hash(select/zc_rg/{e}@{DOM})}}x == 0x ? error/USER_BUSY : user/{e}@{DOM})}}"
        self.assertEqual(b, f"{leg('1001')},{leg('1003')}")

    def test_paging(self):
        e = self.ext("zc_paging_6300")
        s = ET.tostring(e, encoding="unicode")
        self.assertIn("conference_auto_outcall_flags=mute", s)
        self.assertIn("answer-after=0", s)
        self.assertIn("conference_utils_auto_outcall_flags=mute", s)  # the name FreeSWITCH 1.10 actually reads
        outcalls = [x.get("data") for x in e.iter("anti-action") if x.get("application") == "conference_set_auto_outcall"]
        self.assertEqual(len(outcalls), 3)
        self.assertFalse(any("," in o for o in outcalls))  # mod_conference splits the list on ","
        allowed = e.findall("condition")[1]
        self.assertEqual(allowed.get("expression"), "^(1001|1002)$")

    def test_pickup_on_extensions_with_call_handling(self):
        t = tenant()
        t["extensions"][1].update(sid="s-1001", settings={"ring_seconds": 20, "call_waiting": False})
        x = render.dialplan_xml(t)
        self.assertIn("dialed_user=1001:dialed_domain=acme.local}${sofia_contact(*/1001@acme.local)}${zc_pk}", x)  # migration 023 per-extension rules keep *8 pickup

    def test_features_and_pickup(self):
        p = self.ext("zc_group_pickup")
        self.assertIn(f"zcd{SALES.replace('-', '')[:12]}@{DOM}", ET.tostring(p, encoding="unicode"))
        op = self.ext("zc_operator")
        self.assertEqual(op.find(".//action[@application='transfer']").get("data"), f"1000 XML {DOM}")
        self.assertIn(f"${{sofia_contact(*/$1@{DOM})}}${{zc_pk}}", self.xml)
        # features come before the local extensions; pickup legs too
        names = [x.get("name") for x in self.root.iter("extension")]
        self.assertLess(names.index("zc_pickup_reset"), names.index("local_extension"))
        self.assertLess(names.index("zc_operator"), names.index("local_extension"))

    def test_no_groups_renders_as_before(self):
        t = {"id": "t1", "slug": "acme", "sip_domain": DOM, "extensions": [{"ext": "1001", "name": "A", "record_calls": False}]}
        x = render.dialplan_xml(t)
        self.assertNotIn("zc_pk", x)
        self.assertNotIn("zc_operator", x)
        ET.fromstring(x)


if __name__ == "__main__":
    unittest.main()
