"""Lunch and business_trip call statuses (migration 063): opt-in per company, defaults from available /
out_of_office, their own rules and greetings, the status digits and the pbx-control status file."""
import os
import re
import sys
import unittest
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))
import render  # noqa: E402
from test_features import tenant  # noqa: E402

MIGRATION = os.path.join(os.path.dirname(__file__), "..", "..", "..", "deploy", "compose", "migrations",
                         "063_lunch_business_trip.sql")
FOUR = "^(available|away|dnd|out_of_office)$"
SIX = "^(available|away|dnd|out_of_office|lunch|business_trip)$"


def digit_map(x):
    """{digit: status} from zc_fc_status_apply."""
    apply = next(e for e in ET.fromstring(x).iter("extension") if e.get("name") == "zc_fc_status_apply")
    out = {}
    for c in apply.findall("condition"):
        if c.get("field") == "${zc_fc_digit}":
            arg = next(a.get("data") for a in c.findall("action") if a.get("data", "").startswith("zc_feature_arg="))
            out[c.get("expression")[1:-1]] = arg.split("=", 1)[1]
    return out


def handled(**kw):
    return tenant(handled=True, **kw)


def zx(x, ext):
    return next(e for e in ET.fromstring(x).iter("extension") if e.get("name") == f"zx_{ext}")


def zxd(x, sid):
    return next(e for e in ET.fromstring(x).iter("extension") if e.get("name") == f"zxd_{sid}")


def status_regex(ext_el):
    return next(c.get("expression") for c in ext_el.findall("condition") if c.get("field") == "${zc_xstatus}")


def no_ring(ext_el):
    """Statuses whose calls skip ringing (the second ${zc_xstatus} condition), or ()."""
    conds = [c for c in ext_el.findall("condition") if c.get("field") == "${zc_xstatus}"]
    return tuple(conds[1].get("expression")[2:-2].split("|")) if len(conds) > 1 else ()


def routes_by_key(zxd_el):
    """{"<status>/<case>/<who>": first action data} from the zxd_<sid> extension."""
    out = {}
    for c in zxd_el.findall("condition"):
        if c.get("field", "").startswith("${zc_xstatus}/"):
            acts = [a.get("data") for a in c.findall("action")]
            for k in c.get("expression")[2:-2].split("|"):
                out[k] = acts
    return out


class OptIn(unittest.TestCase):
    def test_unused_statuses_leave_the_dial_plan_alone(self):
        t = handled()
        e = t["extensions"][0]
        e["settings"]["forwarding"] = {"away": {"ring": False, "no_answer": {"type": "extension", "value": t["extensions"][1]["ext"]}}}
        x = render.dialplan_xml(t)
        self.assertNotIn("lunch", x)
        self.assertNotIn("business_trip", x)
        self.assertEqual(status_regex(zx(x, e["ext"])), FOUR)
        self.assertEqual(render.tenant_statuses(t), render.BASE_STATUSES)

    def test_default_map_keeps_3_and_4(self):
        t = tenant("3cx")
        x = render.dialplan_xml(t)
        self.assertEqual(digit_map(x), {"0": "available", "1": "away", "2": "dnd", "3": "away", "4": "out_of_office", "9": "auto"})
        self.assertNotIn("lunch", x)

    def test_status_map_opts_in(self):
        t = handled(profile="3cx", status_map={"3": "lunch", "4": "business_trip"})
        x = render.dialplan_xml(t)
        m = digit_map(x)
        self.assertEqual((m["3"], m["4"], m["1"], m["0"]), ("lunch", "business_trip", "away", "available"))
        self.assertEqual(status_regex(zx(x, t["extensions"][0]["ext"])), SIX)

    def test_any_extension_opts_in(self):
        for how in ("status", "rule", "greeting"):
            t = handled()
            e = t["extensions"][1]
            if how == "status":
                e["settings"]["manual_status"] = "business_trip"
            elif how == "rule":
                e["settings"]["forwarding"] = {"lunch": {"ring": False}}
            else:
                e["greetings"] = {"lunch"}
            x = render.dialplan_xml(t)
            # the whole company's dial plan knows them, not only that extension
            self.assertEqual(status_regex(zx(x, t["extensions"][0]["ext"])), SIX, how)

    def test_unknown_status_rings_as_available(self):
        x = render.dialplan_xml(handled())
        c = next(c for c in zx(x, "1000").findall("condition") if c.get("field") == "${zc_xstatus}")
        self.assertEqual(c.find("anti-action").get("data"), "zc_xstatus=available")


class Behaviour(unittest.TestCase):
    def test_defaults_follow_available_and_out_of_office(self):
        t = handled(profile="3cx", status_map={"3": "lunch", "4": "business_trip"})
        x = render.dialplan_xml(t)
        e = t["extensions"][0]
        nr = no_ring(zx(x, e["ext"]))
        self.assertNotIn("lunch", nr)            # rings, like available
        self.assertIn("business_trip", nr)       # straight to voicemail, like out of office
        r = routes_by_key(zxd(x, e["sid"]))
        for case in render.CASES:
            for who in ("int", "ext"):
                self.assertEqual(r[f"lunch/{case}/{who}"], r[f"available/{case}/{who}"])
                self.assertEqual(r[f"business_trip/{case}/{who}"], r[f"out_of_office/{case}/{who}"])

    def test_inherits_the_extensions_own_rules(self):
        f = render.merge_forwarding({"available": {"no_answer": {"type": "mobile"}, "ring_groups": False},
                                     "out_of_office": {"no_answer": {"type": "external", "value": "+966501234567"}}})
        self.assertEqual(f["lunch"], f["available"])
        self.assertEqual(f["business_trip"], f["out_of_office"])
        self.assertFalse(f["lunch"]["ring_groups"])

    def test_own_rule_is_independent(self):
        t = handled()
        e, other = t["extensions"][0], t["extensions"][1]
        e["settings"]["forwarding"] = {"lunch": {"ring": False, "no_answer": {"type": "extension", "value": other["ext"]}}}
        x = render.dialplan_xml(t)
        self.assertIn("lunch", no_ring(zx(x, e["ext"])))
        self.assertNotIn("available", no_ring(zx(x, e["ext"])))
        r = routes_by_key(zxd(x, e["sid"]))
        self.assertIn(f"{other['ext']} XML {t['sip_domain']}", r["lunch/no_answer/ext"])
        self.assertNotIn(f"{other['ext']} XML {t['sip_domain']}", r["available/no_answer/ext"])
        self.assertEqual(render.merge_forwarding(e["settings"]["forwarding"])["lunch"]["ring_groups"], True)  # rest inherited

    def test_greetings_fall_back(self):
        e = {"greetings": {"available", "out_of_office", "default"}}
        self.assertEqual(render.greeting_kind(e, "lunch", "no_answer"), "available")
        self.assertEqual(render.greeting_kind(e, "business_trip", "no_answer"), "out_of_office")
        e["greetings"] |= {"lunch"}
        self.assertEqual(render.greeting_kind(e, "lunch", "no_answer"), "lunch")
        self.assertEqual(render.greeting_kind({"greetings": {"default"}}, "business_trip", "no_answer"), "default")
        self.assertEqual(render.greeting_kind({"greetings": {"busy", "lunch"}}, "lunch", "busy"), "busy")

    def test_status_file_ring_groups(self):
        # pbx_provisioner.ext_status_doc() writes ring_groups for every render.STATUSES from merge_forwarding()
        f = render.merge_forwarding({"available": {"ring_groups": False}})
        self.assertEqual((f["lunch"]["ring_groups"], f["business_trip"]["ring_groups"]), (False, False))
        f = render.merge_forwarding({})
        self.assertEqual((f["available"]["ring_groups"], f["lunch"]["ring_groups"], f["business_trip"]["ring_groups"]),
                         (True, True, False))
        self.assertEqual(f["lunch"]["log_out_queues"], False)
        self.assertEqual(f["business_trip"]["log_out_queues"], True)
        with open(os.path.join(os.path.dirname(__file__), "..", "pbx_provisioner.py")) as fh:
            self.assertIn("for st in render.STATUSES", fh.read())


class Migration(unittest.TestCase):
    def test_lists_agree(self):
        with open(MIGRATION) as f:
            sql = f.read()
        listed = re.search(r"ARRAY\[([^\]]+)\]", sql).group(1)
        self.assertEqual(tuple(re.findall(r"'([a-z_]+)'", listed)), render.STATUSES)
        self.assertIn("'lunch' THEN 'available'", sql)
        self.assertIn("'business_trip' THEN 'out_of_office'", sql)
        self.assertNotIn("pbx_feature_status_map_default", sql)   # the default digits stay as 048 has them


if __name__ == "__main__":
    unittest.main()
