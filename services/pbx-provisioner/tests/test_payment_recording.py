"""A recording that the dial plan starts during a payment pause starts muted, by the marker on the channel alone."""
import re
import unittest
from xml.etree import ElementTree as ET

from test_features import render, tenant


def run(root, number, variables):
    """The actions of the extension for `number`, as mod_dialplan_xml picks them: all conditions first, then the actions."""
    for ext in root.iter("extension"):
        if ext.get("continue") == "true":
            continue
        actions, matched = [], False
        for c in ext.findall("condition"):
            field = c.get("field")
            value = number if field == "destination_number" else re.sub(r"\$\{(\w+)\}", lambda m: variables.get(m[1], ""), field or "")
            hit = field is None or bool(re.search(c.get("expression"), value))
            matched = matched or hit
            actions += [(x.get("application"), x.get("data")) for x in c if x.tag == ("action" if hit else "anti-action")]
            stop = c.get("break", "on-false")
            if stop == "always" or stop == ("on-true" if hit else "on-false"):
                if not hit:
                    matched = False if stop == "on-false" else matched
                break
        if matched and any(a in ("record_session", "bridge") for a, _ in actions):
            return actions
    return []


class RecordingDuringPayment(unittest.TestCase):
    def plans(self):
        """The two ways a recorded extension is written: plain, and with its own call handling."""
        for name, settings in (("plain", None), ("handled", {"version": 2, "forwarding": {}, "ring_seconds": 20})):
            t = tenant()
            t["extensions"] = [{"ext": "1001", "name": "A", "record_calls": True, "sid": 7, **({"settings": settings} if settings else {})}]
            yield name, ET.fromstring(render.dialplan_xml(t))

    def test_muted_unless_there_is_no_payment(self):
        for name, root in self.plans():
            for marker, muted in ((None, False), ("false", False), ("true", True), ("unknown", True), ("-ERR", True)):
                with self.subTest(plan=name, marker=marker):
                    acts = run(root, "1001", {} if marker is None else {"zc_pci_paused": marker})
                    apps = [a for a, _ in acts]
                    at = apps.index("record_session")
                    self.assertEqual("record_session_mask" in apps, muted)
                    if muted:  # the very next action, on the same file
                        self.assertEqual(acts[at + 1], ("record_session_mask", acts[at][1]))
                    self.assertEqual(apps.count("record_session"), 1)
                    self.assertIn("bridge", apps[at:])
                    self.assertTrue(any("1001" in d or "$1" in d for a, d in acts if a == "bridge"))

    def test_no_recording_against_the_rules_and_no_second_one(self):
        ran = "/var/lib/freeswitch/recordings/acme.test/20261221/x.wav"
        for name, root in self.plans():
            for variables, recorded in (({}, True), ({"zc_rec_optout": "false", "zc_queue_recording": "policy"}, True),
                                        ({"zc_queue_recording": "opt_out"}, True), ({"zc_rec_optout": "true"}, False),
                                        ({"zc_queue_recording": "off"}, False), ({"zc_rec_optout": "-ERR"}, False),
                                        ({"zc_queue_recording": "unknown"}, False), ({"zen_recording": ran}, False)):
                for paid in ("", "true"):
                    with self.subTest(plan=name, variables=variables, paid=paid):
                        acts = run(root, "1001", {**variables, "zc_pci_paused": paid})
                        apps = [a for a, _ in acts]
                        self.assertEqual("record_session" in apps, recorded)
                        self.assertEqual(any(a == "set" and d.startswith("zen_recording=") for a, d in acts), recorded)
                        self.assertEqual("record_session_mask" in apps, bool(paid))  # the one that runs already, too
                        self.assertEqual(apps.count("bridge"), 1)  # the call itself goes on

    def test_who_enters_a_queue_is_not_recorded_until_that_is_allowed(self):
        for _, root in self.plans():
            for number in ("8001", "zc_queue_named", "zc_ivr_queued"):
                ext = next(x for x in root.iter("extension") if x.find("condition").get("field") == "destination_number"
                           and re.search(x.find("condition").get("expression"), number))
                for before in ("", "policy", "opt_out", "undecided", "off", "policy_waiting", "opt_out_waiting"):
                    with self.subTest(number=number, before=before):
                        value, acts = before, []
                        for c in ext.findall("condition"):
                            hit = c.get("field") in (None, "destination_number") or bool(re.search(c.get("expression"), before))
                            acts += [x for x in c if x.tag == ("action" if hit else "anti-action")]
                        for x in acts:
                            if x.get("application") in ("event", "answer"):  # pbx-control and the caller come after it
                                break
                            if x.get("data").startswith("zc_queue_recording="):
                                value = x.get("data").split("=")[1]
                        self.assertIn(value, ("undecided", "off", "policy_waiting", "opt_out_waiting"))
                        self.assertIn("answer", [x.get("application") for x in acts])
                        self.assertNotIn("record_session", [a for a, _ in run(root, "1001", {"zc_queue_recording": value})])

    def test_every_recording_in_the_dial_plan_is_covered(self):
        for name, root in self.plans():
            for ext in root.iter("extension"):
                actions = [x for x in ext.iter() if x.tag in ("action", "anti-action")]
                for i, x in enumerate(actions):
                    if x.get("application") == "record_session":
                        self.assertEqual((actions[i + 1].tag, actions[i + 1].get("application")), ("anti-action", "record_session_mask"))

    def test_no_voicemail_message_while_a_payment_holds_the_caller(self):
        shared = tenant()
        shared["shared_voicemail_bytes"] = 50_000_000
        arabic = tenant()
        arabic["language"] = "ar"
        for name, t in (("plain", tenant()), ("handled", tenant(handled=True)), ("shared limit", shared), ("arabic", arabic)):
            root = ET.fromstring(render.dialplan_xml(t))
            main, ctx = root.findall("context")
            deposits = 0
            for cond in main.iter("condition"):
                acts = [(x.get("application"), x.get("data")) for x in cond]
                for i, (app, data) in enumerate(acts):
                    if app == "voicemail" and data.startswith("default ") or app == "lua" and "vm_deposit" in data:
                        deposits += 1
                        self.assertIn(("execute_extension", f"zc_vm_${{zc_pci_paused}} XML {ctx.get('name')}"), acts[max(0, i - 2):i], name)
            self.assertGreater(deposits, 1)
            self.assertEqual(sum(x.get("application") == "execute_extension" for x in main.iter("action")), deposits)  # nothing else
            for marker, held in (("", False), ("false", False), ("true", True), ("unknown", True)):
                ext = next(e for e in ctx.iter("extension") for c in e.findall("condition")
                           if c.get("field") is None or re.search(c.get("expression"), f"zc_vm_{marker}"))
                self.assertEqual("hangup" in [x.get("application") for x in ext.iter("action")], held, (name, marker))


if __name__ == "__main__":
    unittest.main()
