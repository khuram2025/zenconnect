"""Unit tests for the conference access number (056) and the voicemail policy (057) in features.py/render.py."""
import os
import re
import sys
import unittest
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))
import features  # noqa: E402
import render  # noqa: E402
from test_features import first_match, tenant  # noqa: E402

DOM = "acme.local"
MIGRATIONS = os.path.join(os.path.dirname(__file__), "..", "..", "..", "deploy", "compose", "migrations")


def policy(t, **kw):
    t["vm_policy"] = {"operator_transfer": True, "mailbox_limit_mb": 5120, "retention_days": 30, "version": 1, **kw}
    return t


def ext(xml, name):
    for e in ET.fromstring(xml).iter("extension"):
        if e.get("name") == name:
            return e
    return None


def vm_meta(xml):
    """bind_meta_app actions inside voicemail_check (render.py has its own *4 attended-transfer binding)."""
    e = ext(xml, "voicemail_check")
    return 0 if e is None else sum(1 for a in e.iter("action") if a.get("application") == "bind_meta_app")


class Conference(unittest.TestCase):
    def test_off_by_default(self):
        for t in (tenant(), tenant("zenconnect")):
            x = render.dialplan_xml(t)
            self.assertNotIn("zc_fc_conference", x)
            self.assertNotIn("zc_conference_enter", x)
            self.assertEqual(first_match(x, "7000"), "park_retrieve")  # 70xx stay park orbits

    def test_3cx_routes_7000(self):
        x = render.dialplan_xml(tenant("3cx", operator="1003"))
        ET.fromstring(x)
        self.assertEqual(first_match(x, "7000"), "zc_fc_conference")
        self.assertEqual(first_match(x, "*07"), "zc_park_slot_7")      # slot codes untouched
        self.assertEqual(first_match(x, "*17"), "zc_unpark_slot_7")
        self.assertEqual(first_match(x, "7001"), None)                 # no park orbits in the 3CX set
        e = ext(x, "zc_fc_conference")
        acts = [(a.get("application"), a.get("data")) for a in e.iter("action")]
        self.assertIn(("read", f"3 8 {features.PROMPT_TONE} zc_conf_room 10000 #"), acts)
        self.assertIn(("read", f"0 10 {features.PROMPT_TONE} zc_conf_pin 10000 #"), acts)
        self.assertEqual(acts[-3:], [("set", "zc_feature_arg=${zc_conf_room}"), ("set", "zc_feature=conference_join"),
                                     ("transfer", f"zc_feature XML {DOM}")])
        # no PIN is ever compared in the dial plan, and the conference app is only reached through pbx-control
        self.assertNotIn("conference_join", "".join(d or "" for a_, d in acts if a_ == "conference"))
        park = ext(x, "zc_feature")
        self.assertIn("conference_join", [c.get("expression") for c in park.findall("condition")][1])

    def test_enter_needs_pbx_control_vars(self):
        x = render.dialplan_xml(tenant("3cx"))
        e = ext(x, "zc_conference_enter")
        conds = [(c.get("field"), c.get("expression")) for c in e.findall("condition")]
        self.assertEqual(conds[0], ("destination_number", "^zc_conference_enter$"))
        self.assertEqual(conds[1][0], "${zc_conf_flags}")
        self.assertEqual(conds[2], ("${zc_conf_name}", "^zcc-[0-9]{3,8}-acme\\.local$"))
        flags = re.compile(conds[1][1])
        for ok in ("moderator", "moderator|endconf", "wait-mod"):
            self.assertTrue(flags.match(ok), ok)
        for bad in ("", "moderator|nomoh", "wait-mod|moderator", "mute"):
            self.assertFalse(flags.match(bad), bad)
        name = re.compile(conds[2][1])
        self.assertTrue(name.match("zcc-100-acme.local"))
        self.assertFalse(name.match("zcc-100-globex.local"))   # another company's room never
        self.assertFalse(name.match("3001-acme.local"))
        # no dial-out: every auto-outcall variable is cleared right before the conference application
        acts = [(a.get("application"), a.get("data")) for a in e.iter("action")]
        unset = {d for a_, d in acts if a_ == "unset"}
        self.assertTrue(set(features.CONF_OUTCALL_VARS) <= unset)
        self.assertEqual(acts[-1], ("conference", "${zc_conf_name}@default+flags{${zc_conf_flags}}"))
        self.assertNotIn("conference_set_auto_outcall", x[x.index('name="zc_fc_conference"'):x.index('name="zc_feature"')])

    def test_custom_and_off(self):
        self.assertEqual(first_match(render.dialplan_xml(tenant("3cx", {"conference_access": "*72"})), "*72"), "zc_fc_conference")
        x = render.dialplan_xml(tenant("3cx", {"conference_access": None}))
        self.assertNotIn("zc_fc_conference", x)
        self.assertEqual(first_match(x, "7000"), None)

    def test_never_shadows_park_orbits(self):
        # the database refuses it (system_number); a bad row still never takes 70xx from park_auto
        x = render.dialplan_xml(tenant("zenconnect", {"conference_access": "7000"}))
        self.assertNotIn("zc_fc_conference", x)
        self.assertEqual(first_match(x, "7000"), "park_retrieve")

    def test_code_format(self):
        k = features.CATALOGUE["conference_access"][0]
        for ok in ("7000", "*72", "800"):
            self.assertTrue(features.code_ok("conference_access", k, ok), ok)
        for bad in ("1234567", "7000#", "", None):
            self.assertFalse(features.code_ok("conference_access", k, bad), bad)

    def test_migration_format_matches(self):
        sql = open(os.path.join(MIGRATIONS, "056_conference_access.sql")).read()
        self.assertIn("WHEN p_key IN ('voicemail_access', 'operator', 'conference_access')", sql)
        self.assertIn("CHECK (NOT allow_dial_out)", sql)


class VoicemailPolicy(unittest.TestCase):
    def test_no_policy_unchanged(self):
        t = tenant("3cx", operator="1003")
        self.assertNotIn("vm-disk-quota", render.directory_xml(t, {}))
        x = render.dialplan_xml(t)
        self.assertNotIn("vm_operator_extension", x)
        self.assertEqual(vm_meta(x), 0)

    def test_quota(self):
        d = render.directory_xml(policy(tenant()), {})
        ET.fromstring(d)
        q = {p.get("value") for p in ET.fromstring(d).iter("param") if p.get("name") == "vm-disk-quota"}
        self.assertEqual(q, {str(5120 * 1024 * 1024 // 16000)})   # 5 GB = 335 544 s of 8 kHz 16-bit audio
        self.assertEqual(len([p for p in ET.fromstring(d).iter("param") if p.get("name") == "vm-disk-quota"]),
                         len(tenant()["extensions"]))
        self.assertEqual(features.vm_quota_seconds(policy(tenant(), mailbox_limit_mb=10)), 655)
        for bad in (0, 5, 200000, "x", None):
            self.assertIsNone(features.vm_quota_seconds(policy(tenant(), mailbox_limit_mb=bad)), bad)

    def test_operator(self):
        x = render.dialplan_xml(policy(tenant("3cx", operator="1003")))
        ET.fromstring(x)
        e = ext(x, "zc_vm_operator")
        self.assertEqual(e.get("continue"), "true")
        self.assertEqual([a.get("data") for a in e.iter("action")], ["vm_operator_extension=1003 XML acme.local"])
        # before every voicemail entry, so leaving a message (9) and the menu (*9) both have it
        self.assertLess(x.index('name="zc_vm_operator"'), x.index('name="voicemail_check"'))
        check = ext(x, "voicemail_check")
        last = check.findall("condition")[-1]   # (the one before it is the hot-desk mailbox)
        acts = [(a.get("application"), a.get("data")) for a in last.iter("action")]
        self.assertEqual(acts, [("answer", None), ("bind_meta_app", "9 a s transfer::1003 XML acme.local"),
                                ("voicemail", "check default acme.local ${caller_id_number}")])
        self.assertEqual(first_match(x, "6666"), "voicemail_check")

    def test_operator_with_hotdesk(self):
        x = render.dialplan_xml(policy(tenant("3cx", operator="1003")))
        self.assertEqual(vm_meta(x), 2)   # the hot-desk mailbox and the caller's own

    def test_operator_needs_both(self):
        for t in (policy(tenant("3cx", operator="1003"), operator_transfer=False), policy(tenant("3cx")), policy(tenant())):
            x = render.dialplan_xml(t)
            self.assertNotIn("vm_operator_extension", x)
            self.assertEqual(vm_meta(x), 0)

    def test_zenconnect_codes_with_policy(self):
        # a company on the ZenConnect codes may still set a policy: quota and operator work with *98 too
        t = policy(tenant("zenconnect", operator="1003"))
        x = render.dialplan_xml(t)
        self.assertEqual(first_match(x, "*98"), "voicemail_check")
        self.assertIn("vm_operator_extension=1003 XML acme.local", x)


if __name__ == "__main__":
    unittest.main()
