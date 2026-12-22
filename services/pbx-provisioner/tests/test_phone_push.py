import unittest
from xml.etree import ElementTree as ET
from test_features import tenant, render


class PhonePush(unittest.TestCase):
    def test_wait_only_on_subscribed_lines(self):
        for handled in (True, False):
            t = tenant(handled=handled)
            self.assertNotIn("loopback/app=park", render.dialplan_xml(t))
            t["extensions"][0]["phone_push"] = True
            root = ET.fromstring(render.dialplan_xml(t))
            bridges = [e for e in root.iter("action") if "loopback/app=park" in e.get("data", "")]
            self.assertEqual(len(bridges), 1)
            self.assertIn("pickup/zcphone_", bridges[0].get("data"))
            self.assertIn("${zc_phone_attempt}", bridges[0].get("data"))
            pickup = next(e for e in root.iter("extension") if e.get("name") == "phone_app_resume")
            self.assertIn("zcphone_${zc_caller_ext}_${zc_resume_id}@", ET.tostring(pickup, encoding="unicode"))

    def test_an_alert_without_a_pickup_leg_goes_to_pbx_control(self):
        root = ET.fromstring(render.dialplan_xml(tenant()))
        ext = next(e for e in root.iter("extension") if e.get("name") == "phone_app_resume")
        apps = [(x.get("application"), x.get("data")) for x in ext.findall("condition")[1].iter("action")]
        self.assertEqual([a for a, _ in apps], ["set", "pickup", "set", "event", "park"])
        self.assertIn("Event-Subclass=zc::phone", apps[3][1])
        self.assertTrue(apps[2][1].startswith("park_timeout="))  # refused when pbx-control does not answer

    def group(self, strategy, push, rounds=1, members=None):
        t = tenant()
        for e in t["extensions"]:
            if e["ext"] in push:
                e["phone_push"] = True
        g = {"id": "g1", "number": "6300", "name": "Sales", "strategy": strategy, "ring_seconds": 15, "rounds": rounds,
             "members": members or [{"ext": "1001"}, {"ext": "1002"}, {"external": "+966501234567"}],
             "no_answer": {"type": "voicemail", "value": "1000"}}
        t["db_ring_groups"] = [g]
        root = ET.fromstring(render.dialplan_xml(t))
        ext = next(e for e in root.iter("extension") if e.get("name") == "zc_ring_group_6300")
        return [(x.get("application"), x.get("data") or "") for x in ext.iter("action")]

    def test_ring_all_alerts_every_member_with_an_app(self):
        plain = self.group("ring_all", ())
        self.assertFalse([d for _, d in plain if "zcphone" in d or "loopback/app=park" in d or "zc_phone" in d])
        acts = self.group("ring_all", ("1001", "1002"))
        bridges = [d for a, d in acts if a == "bridge"]
        self.assertEqual(len(bridges), 1)
        for e in ("1001", "1002"):
            self.assertIn(f"pickup/zcphone_{e}_${{zc_phone_attempt}}@", bridges[0])
        self.assertEqual(bridges[0].count("loopback/app=park"), 1)
        self.assertIn("process_cdr=false", bridges[0])
        self.assertIn(("set", "zc_phone_source=group"), acts)
        # a member who takes no group calls now is not alerted, and with none left nothing waits
        self.assertIn("${cond(${hash(select/zc_rg/1001@", bridges[0])
        self.assertIn("x == 00x ? error/USER_BUSY : loopback/app=park)}", bridges[0])

    def test_hunt_alerts_one_member_at_a_time(self):
        acts = self.group("hunt", ("1002",), rounds=2)
        bridges = [d for a, d in acts if a == "bridge"]
        self.assertEqual(len(bridges), 6)
        self.assertEqual(["zcphone_1002" in b for b in bridges], [False, True, False] * 2)
        self.assertFalse(any("|" in b for b in bridges))
        names = [d.split("=")[0] for a, d in acts if a in ("set", "unset")]
        self.assertLess(names.index("fail_on_single_reject"), len(names) - 1)
        self.assertEqual(acts[-2], ("unset", "fail_on_single_reject"))  # not kept for the no-answer target
