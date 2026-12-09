"""Unit tests for the call-rules part of render.py (030-032, 040).

    python3 -m unittest -v test_render_callrules     (from services/pbx-provisioner; stdlib only)

They check the rendered XML is well formed, that a tenant without call rules (or with only the
permissive defaults) gets exactly the dial plan it had before, the regular expressions the rules
are built from, and the main pieces of the outbound, permission and inbound rendering. What
FreeSWITCH does with the XML is tested by tests/phase1h_test.sh on the stack."""
import copy
import re
import unittest
import xml.etree.ElementTree as ET

import render

TID = "11111111-1111-1111-1111-111111111111"
T1 = "22222222-2222-2222-2222-222222222222"
T2 = "33333333-3333-3333-3333-333333333333"
SCHED = "44444444-4444-4444-4444-444444444444"
DID1 = "55555555-5555-5555-5555-555555555555"
P_INTL = "66666666-6666-6666-6666-666666666666"
P_NAT = "77777777-7777-7777-7777-777777777777"


def trunk(tid, name, port, default=False, prefix=None):
    return {"id": tid, "tenant_id": TID, "name": name, "host": "192.0.2.10", "port": port, "transport": "udp",
            "auth_mode": "ip", "username": None, "register": False, "codecs": ["PCMA", "PCMU"], "enabled": True,
            "caller_id_mode": "trunk_number", "caller_id_number": "+97145550000", "caller_id_name": None,
            "outbound_prefix": prefix, "is_default_outbound": default, "failover_order": None,
            "max_channels": None, "allow_outbound": True}


def tenant():
    return {
        "id": TID, "slug": "acme", "sip_domain": "acme.local",
        "extensions": [{"ext": "1000"}, {"ext": "1001"}, {"ext": "1002"}],
        "dialing": {"tenant_id": TID, "country_code": "971", "national_prefix": "0", "international_prefix": "00",
                    "emergency_numbers": ["999", "112"], "emergency_trunk_id": None, "emergency_caller_id": None},
        "trunks": [trunk(T1, "main", 5095, default=True), trunk(T2, "backup", 5097, prefix="9")],
        "dids": [{"id": DID1, "tenant_id": TID, "e164": "+97145551001", "target_type": "extension",
                  "target_value": "1001", "enabled": True, "trunk_id": None, "description": None,
                  "use_as_caller_id": False}],
    }


def permissive_policy():
    """What a tenant has after 030-032 + 040 seed and nobody changed anything."""
    return {"rules": [], "rewrites": [], "inbound": [], "lists": [], "classes": [],
            "profiles": {P_INTL: {"name": "International", "allowed_classes": list(render.ALL_CLASSES),
                                  "max_call_seconds": None, "max_concurrent": None}},
            "default_profile": P_INTL, "ext_profile": {}, "dept_exts": {}, "blocks": [],
            "settings": {"reject_anonymous": False, "max_concurrent_external": None}, "schedules": {}}


def parse(xml_parts):
    body = "\n".join(xml_parts) if isinstance(xml_parts, list) else xml_parts
    return ET.fromstring(f"<context>{body}</context>")


def dialplan(t, ivr_ready=frozenset()):
    return render.dialplan_xml(t, ivr_ready)


def trunk_in(t):
    return render.trunk_in_xml(t["dids"], {t["id"]: t}, t["trunks"])


class RegexHelpers(unittest.TestCase):
    def test_range_re_brute_force(self):
        for lo, hi in [("0", "9"), ("3", "5"), ("100", "199"), ("1000", "1099"), ("1000", "1999"), ("1005", "1234"),
                       ("0095", "1203"), ("7", "7"), ("0200", "2999"), ("1234", "1234"), ("1290", "1301")]:
            rx = re.compile(f"^(?:{render.range_re(lo, hi)})$")
            w = len(lo)
            bad = [s for s in (str(n).zfill(w) for n in range(10 ** w)) if bool(rx.match(s)) != (lo <= s <= hi)]
            self.assertEqual(bad, [], f"{lo}-{hi}")

    def test_prefix_range_token(self):
        rx = re.compile(render.prefixes_re(["050-056"]))
        self.assertTrue(rx.match("0501234567") and rx.match("0561234567"))
        self.assertFalse(rx.match("0571234567") or rx.match("0491234567"))
        self.assertTrue(render.ext_tokens_match(["1000-1099"], "1050"))
        self.assertFalse(render.ext_tokens_match(["1000-1099"], "1100"))

    def test_prefixes_and_lengths(self):
        rx = re.compile(render.prefixes_re(["00", "+44", "9"]))
        self.assertTrue(rx.match("00441632"))
        self.assertTrue(rx.match("+441632"))
        self.assertTrue(rx.match("9123"))
        self.assertFalse(rx.match("0441632"))
        lx = re.compile(render.lengths_re(["10", "12-13"]))
        self.assertTrue(lx.match("0501234567"))
        self.assertTrue(lx.match("+971501234567"))
        self.assertFalse(lx.match("05012345"))

    def test_pattern_re(self):
        self.assertTrue(re.match("^" + render.alt_re(["+882*", "+97145551001"]), "+8821234"))
        self.assertTrue(re.match("^" + render.alt_re(["+882*", "+97145551001"]), "+97145551001"))
        self.assertFalse(re.match("^" + render.alt_re(["+882*", "+97145551001"]), "+971455510011"))

    def test_sched_var(self):
        self.assertEqual(render.sched_var(SCHED), "zc_sch_" + SCHED.replace("-", ""))
        self.assertRegex(render.sched_var(SCHED), r"^zc_sch_[0-9a-f]{32}$")


class Unchanged(unittest.TestCase):
    def test_no_policy_and_permissive_policy_render_the_same(self):
        t = tenant()
        base = dialplan(t), trunk_in(t)
        t2 = tenant(); t2["call_policy"] = permissive_policy()
        self.assertFalse(render.outbound_policy_active(t2))
        self.assertFalse(render.inbound_policy_active(t2))
        self.assertEqual((dialplan(t2), trunk_in(t2)), base)
        parse(base[0]); parse(base[1])

    def test_restricted_default_profile_turns_the_policy_on(self):
        t = tenant(); t["call_policy"] = permissive_policy()
        t["call_policy"]["profiles"][P_INTL]["allowed_classes"] = ["local", "national", "mobile", "tollfree"]
        self.assertTrue(render.outbound_policy_active(t))
        x = dialplan(t)
        parse(x)
        self.assertIn('name="zc_pol_profile_' + P_INTL + '"', x)
        self.assertIn('application="execute_extension" data="zc_policy XML acme.local"', x)


class Outbound(unittest.TestCase):
    def setUp(self):
        self.t = tenant()
        cp = permissive_policy()
        cp["rules"] = [
            {"id": "r1", "name": "UK via backup", "match_on": "dialed", "prefixes": ["0044"], "lengths": [],
             "from_extensions": ["1000-1001"], "from_department_ids": [], "action": "route", "block_message": None,
             "routes": [{"position": 1, "trunk_id": T2, "strip": 2, "prepend": "+", "caller_id": "+97145559999"},
                        {"position": 2, "trunk_id": T1, "strip": 2, "prepend": "+", "caller_id": None}]},
            {"id": "r2", "name": "No satellite", "match_on": "e164", "prefixes": ["+882"], "lengths": [],
             "from_extensions": [], "from_department_ids": [], "action": "block", "block_message": "no"},
            {"id": "r3", "name": "Everything else", "match_on": "dialed", "prefixes": [], "lengths": [],
             "from_extensions": [], "from_department_ids": [], "action": "route", "block_message": None,
             "routes": [{"position": 1, "trunk_id": T1, "strip": 0, "prepend": "", "caller_id": None}]},
        ]
        cp["rewrites"] = [{"direction": "out", "trunk_id": None, "pattern": r"^\+9714555(.*)$", "replacement": "+9714666$1"},
                          {"direction": "in", "trunk_id": None, "pattern": r"^0([1-9].*)$", "replacement": "+971$1"}]
        cp["lists"] = [{"direction": "out", "kind": "block", "pattern": "+4479*"},
                       {"direction": "in", "kind": "block", "pattern": "+441632960666"}]
        cp["profiles"][P_NAT] = {"name": "National", "allowed_classes": ["local", "national", "mobile", "tollfree"],
                                 "max_call_seconds": 600, "max_concurrent": 2}
        cp["ext_profile"] = {"1002": P_NAT}
        cp["settings"]["max_concurrent_external"] = 5
        self.t["call_policy"] = cp
        self.x = dialplan(self.t)
        self.root = parse(self.x)

    def ext(self, name):
        e = self.root.find(f".//extension[@name='{name}']")
        self.assertIsNotNone(e, name)
        return e

    def test_rules_replace_the_prefix_and_default_routes(self):
        self.assertNotIn('name="outbound_default_0"', self.x)
        self.assertNotIn('name="outbound_prefix_9_0"', self.x)
        names = [e.get("name") for e in self.root.iter("extension")]
        r = [n for n in names if n.startswith("outbound_rule_") or n == "outbound_no_rule"]
        self.assertEqual(r[:3], ["outbound_rule_1", "outbound_rule_2", "outbound_rule_3"])
        self.assertEqual(r[-1], "outbound_no_rule")
        # emergency and the extension checks come before any rule
        self.assertLess(names.index("emergency"), names.index("outbound_rule_1"))

    def test_rule_conditions_and_routes(self):
        e = self.ext("outbound_rule_1")
        conds = e.findall("condition")
        exprs = [(c.get("field"), c.get("expression")) for c in conds]
        self.assertTrue(any(f == "destination_number" and re.match(x, "00441632960001") and not re.match(x, "0971") for f, x in exprs if x))
        caller = [x for f, x in exprs if f and "zc_caller_ext" in f]
        self.assertTrue(caller and re.match(caller[0], "1001") and not re.match(caller[0], "1002"))
        acts = " ".join(a.get("data") or "" for a in e.iter("action"))
        self.assertIn("zc_rule=r1", acts)
        self.assertNotIn("UK via backup", acts)  # names never reach set (no ${...} expansion)
        self.assertIn("sofia/gateway/zt_" + T2 + "/", acts)
        self.assertIn("sofia/gateway/zt_" + T1 + "/", acts)
        self.assertIn("+97145559999", acts)
        # strip 2, prepend '+': the capture group the legs use
        strip = [x for f, x in exprs if x and x.startswith("^(?:.{2})?")]
        self.assertTrue(strip)
        self.assertEqual(re.match(strip[0], "00441632960001").group(1), "441632960001")

    def test_block_rule(self):
        acts = [a.get("data") for a in self.ext("outbound_rule_2").iter("action")]
        self.assertIn("zc_deny=rule_block", acts)

    def test_policy_helpers(self):
        for n in ("zc_denied", "zc_denied_limit", "zc_pol_profile_" + P_NAT, "zc_pol_number_blocked", "zc_cidrw_0",
                  "zc_pol_company_limit", "zc_pol_limit_" + P_NAT):
            self.assertIsNotNone(self.root.find(f".//extension[@name='{n}']"), n)
        self.assertIn("hash zc_ext_out " + TID + "-${zc_caller_ext} 2", self.x)
        self.assertIn("hash zc_co_out " + TID + " 5", self.x)
        self.assertIn("sched_hangup +600", self.x)
        self.assertIn("respond\" data=\"403", self.x)
        # the outbound block list
        blocked = [c.get("expression") for c in self.root.iter("condition") if c.get("field") == "${zc_e164}"]
        self.assertTrue(any(x and re.match(x, "+447912345678") for x in blocked))

    def test_inbound_block_and_rewrite(self):
        xin = trunk_in(self.t)
        parse(xin)
        self.assertIn("zc_inbound XML acme.local", xin)
        self.assertIn('name="zc_in_blocked"', self.x)
        self.assertIn('name="zc_inrw_0"', self.x)

    def test_names_cannot_break_the_xml(self):
        t = copy.deepcopy(self.t)
        t["call_policy"]["rules"][0]["name"] = "a -- b ${system x} <c> & 'd'"
        t["call_policy"]["profiles"][P_NAT]["name"] = "x--y-->"
        x = dialplan(t)
        parse(x)
        self.assertNotIn("${system", re.sub(r"<!--.*?-->", "", x, flags=re.S))

    def test_every_helper_ends_before_not_found(self):
        # execute_extension hunts the helper's extensions (continue="true"); without a final
        # non-continue extension the hunt falls through to not_found (404) and kills the call
        x = self.x + trunk_in(self.t)
        targets = set(re.findall(r'execute_extension" data="(zc_[a-z_]+) XML', x))
        self.assertTrue({"zc_policy", "zc_norm", "zc_cidrw", "zc_inbound"} <= targets, targets)
        exts = list(self.root.iter("extension"))
        names = [e.get("name") for e in exts]
        for n in targets:
            hits = [i for i, e in enumerate(exts)
                    if any(c.get("field") == "destination_number" and c.get("expression") == f"^{n}$" for c in e.findall("condition"))]
            self.assertTrue(hits, n)
            last = exts[hits[-1]]
            self.assertNotEqual(last.get("continue"), "true", n)
            self.assertLess(hits[-1], names.index("not_found"), n)

    def test_deterministic(self):
        self.assertEqual(dialplan(copy.deepcopy(self.t)), self.x)


class Inbound(unittest.TestCase):
    def test_schedule_rule(self):
        t = tenant(); cp = permissive_policy()
        cp["inbound"] = [{"id": "i1", "name": "After hours", "did_ids": [DID1], "caller_match": "any", "caller_patterns": [],
                          "schedule_id": SCHED, "schedule_state": "not_open", "target_type": "voicemail", "target_value": "1001"},
                         {"id": "i2", "name": "VIP", "did_ids": [], "caller_match": "numbers", "caller_patterns": ["+44*"],
                          "schedule_id": None, "schedule_state": "always", "target_type": "extension", "target_value": "1000"},
                         {"id": "i3", "name": "Spam", "did_ids": [], "caller_match": "anonymous", "caller_patterns": [],
                          "schedule_id": None, "schedule_state": "always", "target_type": "reject", "target_value": None}]
        t["call_policy"] = cp
        self.assertTrue(render.inbound_policy_active(t))
        x = dialplan(t); root = parse(x)
        e = root.find(".//extension[@name='zc_in_rule_1']")
        self.assertIsNotNone(e)
        conds = {c.get("field"): c.get("expression") for c in e.findall("condition")}
        sv = "${" + render.sched_var(SCHED) + "}"
        self.assertIn(sv, conds)
        self.assertTrue(re.match(conds[sv], "closed") and re.match(conds[sv], "holiday") and not re.match(conds[sv], "open"))
        self.assertTrue(re.match(conds["${zc_did}"], "+97145551001"))
        e2 = root.find(".//extension[@name='zc_in_rule_2']")
        c2 = {c.get("field"): c.get("expression") for c in e2.findall("condition")}
        self.assertTrue(any(v and re.match(v, "+441632960001") for v in c2.values()))
        e3 = " ".join(a.get("data") or "" for a in root.find(".//extension[@name='zc_in_rule_3']").iter("action"))
        self.assertIn("603", e3)
        parse(trunk_in(t))


if __name__ == "__main__":
    unittest.main()
