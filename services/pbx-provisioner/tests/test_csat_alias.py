"""Post-call CSAT transfer aliases (054) in the tenant dial plan: an agent transfers the caller to "csat" and the
call reaches the survey IVR (8250). Synthetic tenant only; first_match hunts like FreeSWITCH's XML dialplan."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))
import render  # noqa: E402
from test_ivr_numbers import TID, MAIN, ivr, tenant, first_match  # noqa: E402

SURVEY = "bbbbbbbb-0000-4000-8000-000000000001"
DRAFT = "bbbbbbbb-0000-4000-8000-000000000002"
READY = frozenset({(TID, MAIN), (TID, SURVEY)})


def plan(numbers, surveys, ready=READY):
    t = tenant(numbers)
    t["csat_surveys"] = surveys
    return render.dialplan_xml(t, ready)


class CsatAlias(unittest.TestCase):
    def test_alias_goes_to_the_survey_ivr_number(self):
        x = plan([ivr("8250", flow=SURVEY, name="Survey"), ivr("8000")], [{"flow_id": SURVEY, "transfer_alias": "csat"}])
        name, acts = first_match(x, "csat")
        self.assertEqual(name, "csat_alias_csat")
        self.assertIn(("set", "zc_csat_alias=csat"), acts)
        self.assertEqual(acts[-1], ("transfer", f"8250 XML {tenant([])['sip_domain']}"))
        # and 8250 itself is the IVR number entry that sets zc_ivr_number for the runtime
        self.assertEqual(first_match(x, "8250")[0], "ivr_number_8250")

    def test_alias_does_not_capture_numbers_or_other_names(self):
        x = plan([ivr("8250", flow=SURVEY)], [{"flow_id": SURVEY, "transfer_alias": "csat"}])
        for dialled in ("8250", "1001", "8001", "csatx", "xcsat", "csat1"):
            self.assertNotEqual(first_match(x, dialled)[0], "csat_alias_csat", dialled)

    def test_number_with_a_start_node_is_not_used(self):
        x = plan([ivr("8253", flow=SURVEY, start_node="solved")], [{"flow_id": SURVEY, "transfer_alias": "csat"}])
        _, acts = first_match(x, "csat")
        self.assertIn(("set", f"zc_ivr_flow={SURVEY}"), acts)
        self.assertIn(("unset", "zc_ivr_number"), acts)
        self.assertEqual(acts[-1][1].split()[0], "zc_ivr")

    def test_clashing_or_disabled_number_falls_back_to_the_flow(self):
        # 1001 is an extension: the IVR number is not rendered, so the alias must not transfer to it
        x = plan([ivr("1001", flow=SURVEY), ivr("8254", flow=SURVEY, enabled=False)],
                 [{"flow_id": SURVEY, "transfer_alias": "csat"}])
        _, acts = first_match(x, "csat")
        self.assertEqual(acts[-1][1].split()[0], "zc_ivr")

    def test_unpublished_survey_flow_is_not_available(self):
        x = plan([], [{"flow_id": DRAFT, "transfer_alias": "csat"}])
        _, acts = first_match(x, "csat")
        self.assertEqual(acts[-1][1].split()[0], "zc_ivr_unavailable")

    def test_bad_or_reserved_aliases_are_not_rendered(self):
        x = plan([], [{"flow_id": SURVEY, "transfer_alias": a} for a in ("zc_ivr", "1234", "Bad Alias", "a", "x$(y)")])
        self.assertNotIn("csat_alias_", x)

    def test_no_surveys_renders_nothing_new(self):
        t = tenant([ivr("8000")])
        before = render.dialplan_xml(t, READY)
        t["csat_surveys"] = []
        self.assertEqual(render.dialplan_xml(t, READY), before)
        self.assertNotIn("csat", before)


if __name__ == "__main__":
    unittest.main()
