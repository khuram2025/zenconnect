import unittest
import xml.etree.ElementTree as ET
import render
from test_features import tenant


class SharedLimit(unittest.TestCase):
    def test_shared(self):
        t = tenant("3cx", handled=True)
        old = render.dialplan_xml(t)
        self.assertNotIn("vm_deposit.lua", old)
        t["shared_voicemail_bytes"] = 5_000_000_000
        new = render.dialplan_xml(t)
        def actions(xml):
            return [e.get("data") for e in ET.fromstring(xml).iter("action") if e.get("application") == "voicemail"]
        self.assertTrue(actions(new))
        self.assertEqual(actions(new), [d for d in actions(old) if d.startswith("check ")])
        self.assertGreater(new.count("vm_deposit.lua"), 0)
        for d in actions(old):
            if d.startswith("default "):
                self.assertIn("vm_deposit.lua " + d[8:] + ' 5000000000"', new)

    def test_invalid(self):
        for value in (True, 0, -1, "5000000000", 10**15):
            with self.assertRaises(ValueError):
                render.shared_voicemail(dict(shared_voicemail_bytes=value, sip_domain="example.test"), "")
        for dom in ("..", "/tmp", "x;id", "a b"):
            with self.assertRaises(ValueError):
                render.shared_voicemail(dict(shared_voicemail_bytes=5000000000, sip_domain=dom), "")
