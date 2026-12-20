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
