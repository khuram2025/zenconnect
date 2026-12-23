"""Unit tests for features.py (feature codes, migrations 048/049) and its place in render.dialplan_xml."""
import os
import re
import sys
import unittest
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))
import features  # noqa: E402
import render  # noqa: E402
import test_groups  # noqa: E402

DOM = "acme.local"
MIGRATION = os.path.join(os.path.dirname(__file__), "..", "..", "..", "deploy", "compose", "migrations", "048_feature_codes.sql")

# What render.py always rendered for voicemail and park (before 048), for acme.local.
BUILTIN_BEFORE_048 = """

    <extension name="voicemail_check">
      <condition field="destination_number" expression="^\\*98$">
        <action application="answer"/>
        <action application="voicemail" data="check default acme.local ${caller_id_number}"/>
      </condition>
    </extension>

    <extension name="voicemail_deposit">
      <condition field="destination_number" expression="^\\*99([0-9]{3,6})$">
        <action application="answer"/>
        <action application="sleep" data="500"/>
        <action application="voicemail" data="default acme.local $1"/>
      </condition>
    </extension>

    <extension name="park">
      <condition field="destination_number" expression="^\\*70$">
        <action application="answer"/>
        <action application="valet_park" data="zen_acme.local auto in 7001 7099"/>
      </condition>
    </extension>

    <extension name="park_retrieve">
      <condition field="destination_number" expression="^(70[0-9]{2})$">
        <action application="answer"/>
        <action application="valet_park" data="zen_acme.local $1"/>
      </condition>
    </extension>"""


def tenant(profile=None, overrides=None, operator=None, status_map=None, handled=False):
    t = test_groups.tenant()
    if handled:
        for i, e in enumerate(t["extensions"]):
            e["sid"], e["settings"] = 10 + i, {"version": 1, "forwarding": {}}
    if profile:
        t["feature_codes"] = {"profile": profile, "codes": features.resolve(profile, overrides),
                              "operator_extension": operator, "status_map": status_map or {}}
    return t


def routes(xml):
    """[(extension name, destination regex, continue)] in dial plan order."""
    out = []
    for ext in ET.fromstring(xml).iter("extension"):
        rx = next((c.get("expression") for c in ext.findall("condition") if c.get("field") == "destination_number"), None)
        out.append((ext.get("name"), rx, ext.get("continue") == "true"))
    return out


def first_match(xml, dialled):
    """Name of the first non-continue extension whose destination_number expression matches (PCRE and
    Python re agree on these expressions)."""
    for name, rx, cont in routes(xml):
        if rx and not cont and name != "not_found" and re.search(rx, dialled):
            return name
    return None


class Defaults(unittest.TestCase):
    def test_zenconnect_set_is_unchanged(self):
        x = render.dialplan_xml(tenant())
        # but for the question whether a payment holds the caller, before every message (no_voicemail_in_payment)
        self.assertIn(BUILTIN_BEFORE_048, re.sub(r'<action application="execute_extension" data="zc_vm_[^>]*/>\s*', "", x))
        self.assertEqual(features.features_xml(tenant()), "")
        self.assertNotIn("zc_feature", x)
        self.assertNotIn("${zc_hd}", x)
        # a row that spells out the ZenConnect set renders the same text as no row
        self.assertEqual(render.dialplan_xml(tenant("zenconnect")), x)
        self.assertEqual(render.dialplan_xml(tenant(handled=True)), render.dialplan_xml(tenant("zenconnect", handled=True)))

    def test_pickup_only_while_ringing(self):
        for profile in ("zenconnect", "3cx"):
            for handled in (True, False):
                x = render.dialplan_xml(tenant(profile, handled=handled))
                self.assertNotIn("-last_dial_ext/", x)
                self.assertNotIn('application="intercept"', x)
                leg = "1001" if handled else "$1"
                self.assertIn(f",pickup/zcdir_{leg}@acme.local", x)
                ext = ET.fromstring(x).find(".//extension[@name='directed_pickup']")
                conditions = ext.findall("condition")
                self.assertEqual(conditions[0].find("action").get("data"), "zc_pick_target=$1")
                self.assertEqual(conditions[1].get("field"), "${zc_caller_ext}")
                self.assertEqual(conditions[1].find("action[@application='pickup']").get("data"),
                                 "zcdir_${zc_pick_target}@acme.local")
                self.assertIsNotNone(conditions[2].find("action[@application='hangup']"))
        t = tenant("3cx")
        t["feature_codes"]["codes"]["pickup_directed"] = None
        x = render.dialplan_xml(t)
        self.assertNotIn("zcdir_", x)
        self.assertNotIn('name="directed_pickup"', x)

    def test_default_routes(self):
        x = render.dialplan_xml(tenant())
        for dialled, name in (("*98", "voicemail_check"), ("*991001", "voicemail_deposit"), ("*70", "park"),
                              ("7005", "park_retrieve"), ("**1002", "directed_pickup"), ("*8", "zc_group_pickup"),
                              ("0", "zc_operator"), ("6666", None), ("*62", None), ("*05", None)):
            self.assertEqual(first_match(x, dialled), name, dialled)


class Catalogue(unittest.TestCase):
    def test_matches_migration(self):
        sql = open(MIGRATION).read()
        body = latest_catalogue()
        rows = re.findall(r"\('([a-z_]+)',\s*'([a-z]+)',\s*(NULL|'[^']*'),\s*(NULL|'[^']*'),", body)
        got = {k: (kind, None if zc == "NULL" else zc.strip("'"), None if cx == "NULL" else cx.strip("'")) for k, kind, zc, cx in rows}
        self.assertEqual(got, features.CATALOGUE)
        args = dict(re.findall(r"WHEN '([a-z]+)'\s+THEN '([^']*)'", sql[sql.index("CREATE FUNCTION pbx_feature_arg_re"):]))
        for kind, rx in features.ARG_RE.items():
            self.assertEqual(args.get(kind), rx, kind)
        self.assertIn(json_map(features.STATUS_MAP_DEFAULT), sql)

    def test_resolve(self):
        cx = features.resolve("3cx")
        self.assertEqual((cx["voicemail_access"], cx["voicemail_deposit"], cx["park_slot"], cx["unpark_slot"]), ("6666", "*4", "*0", "*1"))
        self.assertEqual((cx["pickup_directed"], cx["status"], cx["acd_login"], cx["acd_logout"]), ("*20*", "*3", "*62", "*63"))
        self.assertEqual((cx["hide_caller_id"], cx["billing_code"], cx["hotdesk"], cx["park_auto"]), ("*5", "**", "*77*", None))
        self.assertIsNone(features.resolve("3cx", {"hotdesk": None})["hotdesk"])
        self.assertEqual(features.resolve("zenconnect", {"voicemail_access": "999"})["voicemail_access"], "999")

    def test_code_format(self):
        ok = [("voicemail_access", "6666"), ("operator", "0"), ("status", "*3"), ("pickup_directed", "*20*"), ("billing_code", "**")]
        bad = [("status", "3"), ("status", "*"), ("status", "*3#"), ("voicemail_access", "1234567"), ("billing_code", "*1"),
               ("hotdesk", "*77*77*77"), ("status", None)]
        for key, code in ok:
            self.assertTrue(features.code_ok(key, features.CATALOGUE[key][0], code), (key, code))
        for key, code in bad:
            self.assertFalse(features.code_ok(key, features.CATALOGUE[key][0], code), (key, code))


def latest_catalogue():
    """Body of the newest pbx_feature_catalogue() (048, replaced by later migrations such as 056)."""
    mig = os.path.dirname(MIGRATION)
    body = None
    for f in sorted(os.listdir(mig)):
        if re.match(r"^[0-9]{3}_.*\.sql$", f):
            sql = open(os.path.join(mig, f)).read()
            m = re.search(r"FUNCTION pbx_feature_catalogue\(\).*?\n\$\$;", sql, re.S)
            if m:
                body = m.group(0)
    return body


def json_map(m):
    return "{" + ", ".join(f'"{k}": "{v}"' for k, v in m.items()) + "}"


class ThreeCX(unittest.TestCase):
    def setUp(self):
        self.t = tenant("3cx", operator="1003", handled=True)
        self.x = render.dialplan_xml(self.t)
        ET.fromstring(self.x)

    def test_routes(self):
        for dialled, name in (
                ("6666", "voicemail_check"), ("*41001", "voicemail_deposit"), ("*991001", "voicemail_deposit_system"),
                ("*00", "zc_park_slot_0"), ("*09", "zc_park_slot_9"), ("*10", "zc_unpark_slot_0"), ("*19", "zc_unpark_slot_9"),
                ("*20*1002", "directed_pickup"), ("*3", "zc_fc_status"), ("*31", "zc_fc_status"), ("*62", "zc_fc_acd_login"),
                ("*63", "zc_fc_acd_logout"), ("*51002", "zc_fc_hide_cid"), ("*5+971501234567", "zc_fc_hide_cid"),
                ("*5112", "zc_fc_hide_cid_emergency"), ("0501234567**42", "zc_fc_billing_code"),
                ("+971501234567**7", "zc_fc_billing_code"), ("*77*1001", "zc_fc_hotdesk_login"), ("*77*", "zc_fc_hotdesk_logout"),
                ("*8", "zc_group_pickup"), ("0", "zc_operator"),
                # gone with the 3CX set: ZenConnect's own park and pickup codes
                ("*98", None), ("*70", None), ("7005", None), ("**1002", None), ("*000", None)):
            self.assertEqual(first_match(self.x, dialled), name, dialled)

    def test_operator_fallback_after_department(self):
        names = [n for n, _, _ in routes(self.x)]
        self.assertLess(names.index("zc_operator"), names.index("zc_operator_company"))
        self.assertIn('data="1003 XML acme.local"', self.x)
        self.assertNotIn("zc_operator_company", render.dialplan_xml(tenant("3cx")))

    def test_emergency_keeps_caller_id(self):
        t = tenant("3cx")
        t["dialing"] = {"country_code": "971", "emergency_numbers": None}
        x = render.dialplan_xml(t)
        self.assertEqual(first_match(x, "*5999"), "zc_fc_hide_cid_emergency")
        ext = next(e for e in ET.fromstring(x).iter("extension") if e.get("name") == "zc_fc_hide_cid_emergency")
        self.assertNotIn("privacy", ET.tostring(ext, encoding="unicode"))

    def test_hide_cid_is_anonymous(self):
        ext = next(e for e in ET.fromstring(self.x).iter("extension") if e.get("name") == "zc_fc_hide_cid")
        data = [a.get("data") for a in ext.iter("action")]
        self.assertIn("full", data)
        self.assertIn("effective_caller_id_number=anonymous", data)
        self.assertIn("effective_caller_id_name=Anonymous", data)
        self.assertLess(data.index("effective_caller_id_number=anonymous"), len(data) - 1)  # before the transfer

    def test_actor_only_for_own_phones(self):
        root = ET.fromstring(self.x)
        for name in ("zc_fc_status", "zc_fc_acd_login", "zc_fc_acd_logout", "zc_fc_hotdesk_login", "zc_fc_hotdesk_logout"):
            ext = next(e for e in root.iter("extension") if e.get("name") == name)
            first = ext.findall("condition")[0]
            self.assertEqual((first.get("field"), first.get("expression")), ("${zc_caller_ext}", "^[0-9]+$"), name)
            self.assertEqual(len(list(first)), 0, name)  # no actions before the caller is known

    def test_status_digits(self):
        t = tenant("3cx", status_map={"5": "dnd", "x": "dnd", "6": "bogus"})
        ext = next(e for e in ET.fromstring(render.dialplan_xml(t)).iter("extension") if e.get("name") == "zc_fc_status_apply")
        got = {c.get("expression")[1:-1]: c.find("action[@data]").get("data") for c in ext.findall("condition")
               if c.get("field") == "${zc_fc_digit}"}
        want = {**features.STATUS_MAP_DEFAULT, "5": "dnd"}
        self.assertEqual({d: v for d, v in got.items()}, {d: "zc_feature=status" for d in want})
        args = [a.get("data") for c in ext.findall("condition") for a in c.findall("action") if a.get("data", "").startswith("zc_feature_arg=")]
        self.assertEqual(args, [f"zc_feature_arg={want[d]}" for d in sorted(want)])

    def test_park_slots_refuse_busy_and_empty(self):
        root = ET.fromstring(self.x)
        park = next(e for e in root.iter("extension") if e.get("name") == "zc_park_slot_3")
        conds = park.findall("condition")
        self.assertEqual(conds[1].get("field"), "${valet_info(zcslot_acme.local)}")
        self.assertEqual(conds[1].get("expression"), ">3</extension>")
        self.assertEqual(conds[1].find("action[@application='respond']").get("data"), "486 Park slot in use")
        self.assertEqual(conds[2].find("action[@application='valet_park']").get("data"), "zcslot_acme.local 3")
        unpark = next(e for e in root.iter("extension") if e.get("name") == "zc_unpark_slot_3")
        self.assertEqual(unpark.findall("condition")[1].find("action[@application='valet_park']").get("data"), "zcslot_acme.local 3")
        self.assertIsNotNone(unpark.findall("condition")[2].find("action[@application='hangup']"))
        # no automatic recall: nothing sets a valet parking timeout
        self.assertNotIn("valet_parking_timeout", self.x)

    def test_hotdesk_legs(self):
        self.assertIn("${sofia_contact(*/1001@acme.local)}${zc_pk}${zc_hd}", self.x)
        x = render.dialplan_xml(tenant("3cx", overrides={"hotdesk": None}, handled=True))
        self.assertNotIn("${zc_hd}", x)
        self.assertNotIn("zc_hotdesk", x)
        self.assertIn("hotdesk_login", self.x)

    def test_feature_park(self):
        ext = next(e for e in ET.fromstring(self.x).iter("extension") if e.get("name") == "zc_feature")
        data = [a.get("data") for a in ext.iter("action")]
        self.assertIn("park_timeout=15:NORMAL_TEMPORARY_FAILURE", data)
        self.assertIn("Event-Subclass=zc::feature,Event-Name=CUSTOM", data)

    def test_custom_codes(self):
        t = tenant("3cx", overrides={"voicemail_access": "*97", "park_slot": "*60", "unpark_slot": "*61", "billing_code": "***"})
        x = render.dialplan_xml(t)
        for dialled, name in (("*97", "voicemail_check"), ("6666", None), ("*605", "zc_park_slot_5"), ("*615", "zc_unpark_slot_5"),
                              ("0501234567***9", "zc_fc_billing_code"), ("*05", None)):
            self.assertEqual(first_match(x, dialled), name, dialled)

    def test_bad_code_dropped(self):
        t = tenant("3cx")
        t["feature_codes"]["codes"]["status"] = "3"   # the database refuses this; the renderer must not break
        t["feature_codes"]["codes"]["acd_login"] = "*6<2"
        x = render.dialplan_xml(t)
        ET.fromstring(x)
        self.assertNotIn("zc_fc_status", x)
        self.assertNotIn("zc_fc_acd_login", x)


if __name__ == "__main__":
    unittest.main()
