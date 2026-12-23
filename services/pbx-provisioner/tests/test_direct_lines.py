"""How many direct calls one extension has at a time (browser phone call waiting), for ZC_DIRECT_CALL_TENANTS."""
import os
import unittest
from unittest import mock
from xml.etree import ElementTree as ET

from test_features import render, tenant


class DirectLines(unittest.TestCase):
    def limits(self, **env):
        t = tenant()
        with mock.patch.dict(os.environ, {"ZC_DIRECT_CALL_TENANTS": t["id"], **env}):
            root = ET.fromstring(render.dialplan_xml(t))
        guard = next(e for e in root.iter("extension") if e.get("name") == "zc_direct_guard")
        return [a.get("data").split()[3] for a in guard.iter("action") if a.get("application") == "limit"]

    def test_four_unless_set(self):
        self.assertEqual(self.limits(), ["4", "4"])
        self.assertEqual(self.limits(ZC_DIRECT_CALL_LINES=""), ["4", "4"])

    def test_one_keeps_the_single_line_guard(self):
        self.assertEqual(self.limits(ZC_DIRECT_CALL_LINES="1"), ["1", "1"])

    def test_nonsense_is_not_rendered(self):
        self.assertEqual(self.limits(ZC_DIRECT_CALL_LINES="0; x"), ["4", "4"])


if __name__ == "__main__":
    unittest.main()
