"""IVR numbers (044) in the tenant dial plan, and the real routing precedence of the numbers a phone dials.

`first_match` walks the rendered context the way FreeSWITCH's XML dialplan hunts: extensions in file order,
continue="true" extensions never end the hunt, the first extension whose destination_number condition
matches takes the call. Synthetic tenant only.
"""
import os
import re
import sys
import unittest
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))
import render  # noqa: E402
from test_groups import tenant as groups_tenant  # noqa: E402

TID = "t1"
MAIN = "aaaaaaaa-0000-4000-8000-000000000001"
SUPPORT = "aaaaaaaa-0000-4000-8000-000000000002"
DRAFT = "aaaaaaaa-0000-4000-8000-000000000003"


def tenant(numbers):
    t = groups_tenant()
    t["ivr_numbers"] = numbers
    return t


def ivr(number, flow=MAIN, **kw):
    return {"tenant_id": TID, "number": number, "flow_id": flow, "start_node": None, "language": None, "name": None,
            "enabled": True, "schedule_override": None, **kw}


def context(xml):
    root = ET.fromstring(xml)
    return root.find("context")


def first_match(xml, number):
    """(extension name, its actions as (app, data)) for a dialled number."""
    for ext in context(xml).findall("extension"):
        if ext.get("continue") == "true":
            continue
        conds = [c for c in ext.findall("condition") if c.get("field") == "destination_number"]
        if not conds:
            continue
        if all(re.search(c.get("expression"), number) for c in conds):
            acts = [(x.get("application"), x.get("data")) for c in ext.findall("condition") for x in c.findall("action")]
            return ext.get("name"), acts
    return None, []


READY = frozenset({(TID, MAIN), (TID, SUPPORT)})


class IvrNumbers(unittest.TestCase):
    def setUp(self):
        self.t = tenant([ivr("8000", name="Main menu"),
                         ivr("8050", flow=SUPPORT, start_node="support_menu", language="ar"),
                         ivr("5000", schedule_override={"mode": "holiday", "from": "2030-01-01T00:00:00Z",
                                                        "until": "2030-01-02T00:00:00+04:00", "reason": "Eid"}),
                         ivr("8060", flow=DRAFT),                        # flow not published
                         ivr("8070", enabled=False),                     # switched off
                         ivr("1001"),                                    # clashes with an extension (legacy row)
                         ivr("7001"),                                    # reserved (park) - never rendered
                         ivr("80x1")])                                   # bad number - never rendered
        self.xml = render.dialplan_xml(self.t, READY)

    def test_xml_is_well_formed(self):
        ET.fromstring(self.xml)

    def test_ivr_number_in_queue_range_runs_the_flow(self):
        name, acts = first_match(self.xml, "8000")
        self.assertEqual(name, "ivr_number_8000")
        self.assertIn(("set", f"zc_ivr_flow={MAIN}"), acts)
        self.assertIn(("unset", "zc_ivr_node"), acts)
        self.assertIn(("unset", "zc_ivr_override"), acts)
        self.assertEqual(acts[-1], ("transfer", "zc_ivr XML acme.local"))
        self.assertFalse(any(a == "set" and d.startswith("zc_ivr_language=") for a, d in acts),
                         "no language on the number: the caller's earlier choice is kept")

    def test_queue_transfer_binding_is_on_called_leg(self):
        for name in ("acd_queue", "zc_queue_named", "zc_ivr_queued"):
            node = ET.fromstring(self.xml).find(f".//extension[@name='{name}']")
            binds = node.findall(".//action[@application='bind_meta_app']")
            self.assertEqual([a.get("data") for a in binds],
                             ["4 b s execute_extension::zen_att_xfer XML acme.local"])

    def test_other_80xx_numbers_still_reach_the_acd(self):
        for n in ("8001", "8049", "8099"):
            name, acts = first_match(self.xml, n)
            self.assertEqual(name, "acd_queue", n)
            self.assertIn(("event", "Event-Subclass=zc::queue,Event-Name=CUSTOM,zc_action=enqueue"), acts)

    def test_submenu_number_starts_at_its_node_in_its_language(self):
        name, acts = first_match(self.xml, "8050")
        self.assertEqual(name, "ivr_number_8050")
        self.assertIn(("set", f"zc_ivr_flow={SUPPORT}"), acts)
        self.assertIn(("set", "zc_ivr_node=support_menu"), acts)
        self.assertIn(("set", "zc_ivr_language=ar"), acts)

    def test_number_outside_the_queue_range_with_a_timed_override(self):
        name, acts = first_match(self.xml, "5000")
        self.assertEqual(name, "ivr_number_5000")
        self.assertIn(("set", "zc_ivr_override=holiday|2030-01-01T00:00:00Z|2030-01-02T00:00:00+04:00"), acts)

    def test_unpublished_or_disabled_numbers_say_not_available(self):
        for n in ("8060", "8070"):
            name, acts = first_match(self.xml, n)
            self.assertEqual(name, f"ivr_number_{n}", n)
            self.assertEqual(acts[-1], ("transfer", "zc_ivr_unavailable XML acme.local"), n)
            self.assertFalse(any(d and d.startswith("zc_ivr_flow=") for _, d in acts), n)

    def test_extension_keeps_a_clashing_number(self):
        name, _ = first_match(self.xml, "1001")
        self.assertNotEqual(name, "ivr_number_1001")
        self.assertIn("IVR number 1001 left out", self.xml)

    def test_reserved_and_malformed_numbers_are_never_rendered(self):
        self.assertNotIn("ivr_number_7001", self.xml)
        self.assertNotIn("80x1", self.xml)
        self.assertEqual(first_match(self.xml, "7001")[0], "park_retrieve")

    def test_no_numbers_renders_as_before(self):
        before = render.dialplan_xml(tenant([]), READY)
        self.assertNotIn("ivr_number_", before)
        self.assertNotIn("IVR numbers (044)", before)

    def test_bad_override_values_are_dropped(self):
        self.assertEqual(render.ivr_override_value({"mode": "lunch"}), "")
        self.assertEqual(render.ivr_override_value({"mode": "closed", "until": "tomorrow"}), "closed||")
        self.assertEqual(render.ivr_override_value(None), "")


class Precedence(unittest.TestCase):
    """The order a dialled number is resolved in today, with IVR numbers added (docs/ivr-numbers.md)."""

    def test_order_of_entries(self):
        t = tenant([ivr("8000")])
        names = [e.get("name") for e in context(render.dialplan_xml(t, READY)).findall("extension")
                 if e.get("continue") != "true"]
        pos = {n: i for i, n in enumerate(names)}
        order = ["echo", "voicemail_check", "park", "park_retrieve", "conference", "ivr_number_8000", "acd_queue",
                 "zc_hold"]
        self.assertEqual(sorted(order, key=pos.__getitem__), order)
        # ring groups / departments and phones come after the queue range catch-all
        self.assertLess(pos["acd_queue"], min(i for n, i in pos.items() if n.startswith("rg_") or n.startswith("ring_group")
                                              or n.startswith("local_extension") or n.startswith("zx_")))

    def test_who_answers_each_number(self):
        xml = render.dialplan_xml(tenant([ivr("8000"), ivr("5000")]), READY)
        for number, want in (("9196", "echo"), ("7005", "park_retrieve"), ("3001", "conference"),
                             ("8000", "ivr_number_8000"), ("8001", "acd_queue"), ("5000", "ivr_number_5000"),
                             ("9300", "zc_hold"), ("1002", None)):
            name, _ = first_match(xml, number)
            if want:
                self.assertEqual(name, want, number)
            else:  # a phone
                self.assertTrue(name and (name.startswith("local_extension") or name.startswith("zx_")), (number, name))


if __name__ == "__main__":
    unittest.main()
