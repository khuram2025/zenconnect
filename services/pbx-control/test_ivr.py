"""IVR runtime (ivr.py) on synthetic calls: a fake event socket plays the caller (keys per attempt) and
records what FreeSWITCH was asked to do. No FreeSWITCH, NATS or network.

Fixture: a 3CX-style bilingual tree in one flow (language menu -> hours check -> main menu -> nested sales
menu with a "back" key), entered on different IVR numbers (044) with their own start node, language and
schedule override.
"""
import asyncio
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

TMP = tempfile.mkdtemp(prefix="zc-ivr-test-")
os.environ["ZEN_DIR"] = TMP
os.environ["FS_IVR_DIR"] = "/fs/ivr"
sys.path.insert(0, os.path.dirname(__file__))
import ivr  # noqa: E402

TID = "11111111-1111-4111-8111-111111111111"
FLOW = "22222222-2222-4222-8222-222222222222"
CALL = "33333333-3333-4333-8333-333333333333"
DOM = "acme.local"
ALWAYS = {"timezone": "Asia/Dubai", "weekly": [{"days": list(ivr.DAYS), "open": "00:00", "close": "24:00"}]}


def rec(name):
    return {"audio": {"en": f"{name}-en", "ar": f"{name}-ar"}}


def menu(id_, prompt, options, **kw):
    return {"id": id_, "type": "collect_dtmf", "mode": "menu", "prompt": rec(prompt), "min_digits": 1, "max_digits": 1,
            "timeout_ms": 4000, "max_attempts": 3, "on_failure": "operator", "options": options, **kw}


DEFINITION = {
    "schema_version": "zenconnect.ivr/v1", "name": "Synthetic 3CX tree", "languages": ["en", "ar"],
    "default_language": "en", "start": "language",
    "emergency": {"pack": "default", "numbers": ["112", "999"], "destination": "112"},
    "schedules": {"hours": ALWAYS},
    "nodes": [
        menu("language", "language", {"1": {"next": "hours", "set": {"language": "en"}},
                                      "2": {"next": "hours", "set": {"language": "ar"}}},
             max_attempts=2, on_no_input="hours", on_invalid="hours"),
        {"id": "hours", "type": "condition", "branches": [
            {"when": {"schedule": "hours", "is": "open"}, "next": "main"},
            {"when": {"schedule": "hours", "is": "holiday"}, "next": "holiday_msg"}], "else": "closed_msg"},
        menu("main", "main", {"1": {"next": "sales"}, "2": {"next": "queue_number"}, "3": {"next": "queue_full"},
                              "4": {"next": "queue_timeout_ext"}, "0": {"next": "operator"}},
             max_digits=4, direct_dial={"timeout_s": 15, "on_failure": "operator"},
             no_input_prompt=rec("noinput"), invalid_prompt=rec("invalid"), retry_prompt=rec("retry"),
             on_no_input="voicemail", on_invalid="operator", max_no_input=2),
        menu("sales", "sales", {"1": {"next": "sales_ext"}, "2": {"next": "to_support_ivr"}, "*": {"next": "main"}},
             invalid_prompt=rec("invalid"), on_invalid="main", on_no_input="main"),
        {"id": "sales_ext", "type": "route", "target": {"kind": "extension", "extension": "1001"}, "timeout_s": 20,
         "on_failure": "voicemail"},
        {"id": "to_support_ivr", "type": "transfer", "to": "8050", "on_failure": "operator"},
        {"id": "queue_number", "type": "route", "target": {"kind": "queue", "queue": "8001"}, "timeout_s": 300,
         "on_failure": "voicemail"},
        {"id": "queue_full", "type": "route", "target": {"kind": "queue", "queue": "support"}, "timeout_s": 300,
         "use_queue_overflow": True, "on_failure": "voicemail"},
        {"id": "queue_timeout_ext", "type": "route", "target": {"kind": "queue", "queue": "8001"}, "timeout_s": 300,
         "timeout_target": {"kind": "extension", "extension": "1005"}, "on_failure": "voicemail"},
        {"id": "operator", "type": "route", "target": {"kind": "extension", "extension": "1000"}, "timeout_s": 20,
         "on_failure": "voicemail"},
        {"id": "voicemail", "type": "route", "target": {"kind": "voicemail", "extension": "1000"}},
        {"id": "closed_msg", "type": "play", "prompt": rec("closed"), "next": "bye"},
        {"id": "holiday_msg", "type": "play", "prompt": rec("holiday"), "next": "bye"},
        {"id": "bye", "type": "hangup"},
    ],
}


def write_flow(defn):
    # Another test module may import ivr first with its own ZEN_DIR, so pin the import-time paths here.
    ivr.FLOW_DIR, ivr.FS_FLOW_DIR = Path(TMP) / "ivr", "/fs/ivr"
    d = Path(TMP) / "ivr"
    d.mkdir(parents=True, exist_ok=True)
    (d / f"{FLOW}.json").write_text(json.dumps({"tenant_id": TID, "flow_id": FLOW, "version": 3, "definition": defn}))
    for lang in ("en", "ar"):
        p = d / "prompts" / TID / lang
        p.mkdir(parents=True, exist_ok=True)
        for name in ("language", "main", "noinput", "invalid", "retry", "sales", "closed", "holiday"):
            (p / f"{name}-{lang}.wav").write_bytes(b"RIFF")
    ivr._flows.clear()


class FakeESL:
    def __init__(self, ctl):
        self.ctl = ctl

    async def api(self, cmd):
        self.ctl.api_calls.append(cmd)
        return "+OK"


class FakeCtl:
    """Caller script: one entry per key-reading attempt ("" = no key before the timeout)."""

    def __init__(self, keys, enqueue_reply=None, users=("1000", "1001", "1005"), answer=False):
        self.keys = list(keys)
        self.api_calls, self.apps, self.enqueues, self.transfers, self.media = [], [], [], [], []
        self.esl = FakeESL(self)
        self.enqueue_reply = enqueue_reply or {"ok": True, "contact_id": "c1", "queue_id": "q1"}
        self.users, self.answer = set(users), answer
        self.pending = ""

    async def execute(self, u, name, arg=""):
        self.apps.append((name, arg))
        if name == "read":
            entry = self.keys.pop(0) if self.keys else ""
            self.pending = entry[1:]
            return {"variable_zc_ivr_digit": entry[:1]}
        if name == "play_and_get_digits":
            upto = int(arg.split()[1])
            got, self.pending = self.pending[:upto], self.pending[upto:]
            return {"variable_zc_ivr_more": got}
        if name == "bridge":
            return {"variable_originate_disposition": "SUCCESS" if self.answer else "NO_ANSWER"}
        return {}

    def is_user(self, dom, ext):
        return ext in self.users

    def is_number(self, dom, ext):
        return ext.startswith("80")

    async def request_enqueue(self, tid, u, req):
        self.enqueues.append(req)
        return self.enqueue_reply

    async def set_queue_vars(self, u, rep):
        pass

    async def transfer(self, tid, u, target):
        self.transfers.append(target)
        return {"ok": True}

    async def queue_media(self, tid, u, rep):
        self.media.append(rep)

    async def publish_event(self, *a):
        pass

    def domain(self, tid):
        return DOM if tid == TID else None

    def own_ips(self):
        return set()


class FakeRuntime(ivr.Runtime):
    def __init__(self, ctl):
        super().__init__(ctl)
        self.events = []

    async def publish(self, tid, kind, data, correlation):
        self.events.append((kind, data))

    async def tts(self, defn, lang, text, flow_id, wait=0):
        return None

    def prerender(self, doc):
        pass


def run(ctl, number=None, node="", language="", override=""):
    """Start the flow the way the dial plan does (CUSTOM zc::ivr with the channel variables) and wait."""
    async def go():
        rt = FakeRuntime(ctl)
        e = {"Unique-ID": CALL, "variable_zc_tenant_id": TID, "variable_zc_ivr_flow": FLOW, "variable_zc_ivr_node": node,
             "variable_zc_ivr_language": language, "variable_zc_ivr_override": override,
             "variable_zc_ivr_number": number or "", "Caller-Caller-ID-Number": "+97150000000",
             "Answer-State": "early"}
        rt.start(e)
        task, sess = rt.runs[CALL]
        await task
        return rt, sess
    return asyncio.run(go())


def played(ctl):
    """Recordings the caller heard, in order (read prompts and playback)."""
    out = []
    for name, arg in ctl.apps:
        if name == "read":
            f = arg.split()[2]
            files = f[len("file_string://"):].split("!") if f.startswith("file_string://") else [f]
            out += [x.rsplit("/", 1)[-1][:-4] for x in files if x.endswith(".wav")]
        elif name == "playback" and arg.endswith(".wav"):
            out.append(arg.rsplit("/", 1)[-1][:-4])
    return out


def iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


class Bilingual(unittest.TestCase):
    def setUp(self):
        write_flow(DEFINITION)

    def test_arabic_choice_carries_into_nested_menus(self):
        ctl = FakeCtl(["2", "1", "1"], answer=True)  # Arabic, sales, extension
        rt, s = run(ctl, number="8000")
        self.assertEqual(played(ctl), ["language-en", "main-ar", "sales-ar"])
        self.assertIn(f"uuid_setvar {CALL} zc_ivr_language ar", ctl.api_calls)
        self.assertEqual((s.outcome, s.target), ("routed", "extension:1001"))
        started = [d for k, d in rt.events if k == "started"][0]
        self.assertEqual(started["number"], "8000")

    def test_back_key_returns_to_the_parent_menu(self):
        ctl = FakeCtl(["1", "1", "*", "0"], answer=True)  # English, sales, back, operator
        _, s = run(ctl)
        self.assertEqual(played(ctl), ["language-en", "main-en", "sales-en", "main-en"])
        self.assertEqual(s.target, "extension:1000")

    def test_submenu_number_starts_at_its_node_in_its_language(self):
        ctl = FakeCtl(["1"], answer=True)
        _, s = run(ctl, number="8050", node="sales", language="ar")
        self.assertEqual(played(ctl), ["sales-ar"])
        self.assertEqual(s.target, "extension:1001")

    def test_no_language_choice_defaults_to_english(self):
        ctl = FakeCtl(["", "", "0"], answer=True)  # silence twice on the language menu, then operator
        _, s = run(ctl)
        self.assertEqual(played(ctl), ["language-en", "language-en", "main-en"])
        self.assertEqual(s.target, "extension:1000")

    def test_transfer_to_another_ivr_number(self):
        ctl = FakeCtl(["2", "1", "2"])
        _, s = run(ctl)
        self.assertIn(f"uuid_transfer {CALL} 8050 XML {DOM}", ctl.api_calls)
        self.assertEqual((s.outcome, s.target), ("transferred", "8050"))


class Retries(unittest.TestCase):
    def setUp(self):
        write_flow(DEFINITION)

    def test_invalid_keys_play_the_invalid_prompt_then_go_to_on_invalid(self):
        ctl = FakeCtl(["1", "7", "8", "9"], answer=True)
        _, s = run(ctl)
        self.assertEqual(played(ctl), ["language-en", "main-en", "invalid-en", "main-en", "invalid-en", "main-en"])
        self.assertEqual(s.target, "extension:1000")  # on_invalid = operator

    def test_silence_plays_the_no_input_prompt_then_goes_to_on_no_input(self):
        ctl = FakeCtl(["1", "", ""])  # max_no_input = 2
        _, s = run(ctl)
        self.assertEqual(played(ctl), ["language-en", "main-en", "noinput-en", "main-en"])
        self.assertEqual((s.outcome, s.target), ("routed", "voicemail:1000"))  # on_no_input
        self.assertIn(f"uuid_transfer {CALL} *991000 XML {DOM}", ctl.api_calls)

    def test_last_failure_kind_picks_the_destination(self):
        ctl = FakeCtl(["1", "", "7", ""])
        _, s = run(ctl)
        # no input, invalid, no input: 3 attempts used, the last was silence
        self.assertEqual(played(ctl), ["language-en", "main-en", "noinput-en", "main-en", "invalid-en", "main-en"])
        self.assertEqual(s.target, "voicemail:1000")

    def test_retry_prompt_is_used_when_no_kind_prompt(self):
        d = json.loads(json.dumps(DEFINITION))
        main = next(n for n in d["nodes"] if n["id"] == "main")
        del main["invalid_prompt"]
        write_flow(d)
        ctl = FakeCtl(["1", "7", "0"], answer=True)
        run(ctl)
        self.assertEqual(played(ctl), ["language-en", "main-en", "retry-en", "main-en"])

    def test_only_on_failure_keeps_the_old_behaviour(self):
        d = json.loads(json.dumps(DEFINITION))
        main = next(n for n in d["nodes"] if n["id"] == "main")
        for k in ("on_no_input", "on_invalid", "max_no_input"):
            del main[k]
        main["on_failure"] = "closed_msg"
        write_flow(d)
        ctl = FakeCtl(["1", "", "7", ""])
        _, s = run(ctl)
        self.assertEqual(s.outcome, "hangup")
        self.assertEqual(played(ctl)[-1], "closed-en")

    def test_only_the_terminator_counts_as_invalid(self):
        ctl = FakeCtl(["1", "#", "#", "#"], answer=True)
        _, s = run(ctl)
        self.assertEqual(s.target, "extension:1000")  # on_invalid

    def test_emergency_number_beats_the_menu(self):
        ctl = FakeCtl(["1", "999"])
        _, s = run(ctl)
        self.assertEqual((s.outcome, s.target), ("emergency", "112"))

    def test_direct_dial_to_a_queue_number_from_the_menu(self):
        ctl = FakeCtl(["1", "8001"])
        _, s = run(ctl)
        self.assertIn(f"uuid_transfer {CALL} 8001 XML {DOM}", ctl.api_calls)
        self.assertEqual(s.target, "extension:8001")


class Schedules(unittest.TestCase):
    def setUp(self):
        write_flow(DEFINITION)
        self.now = datetime.now(timezone.utc)

    def test_number_override_holiday_beats_open_hours(self):
        ctl = FakeCtl(["1"])
        _, s = run(ctl, override=f"holiday|{iso(self.now - timedelta(hours=1))}|{iso(self.now + timedelta(hours=1))}")
        self.assertEqual(played(ctl), ["language-en", "holiday-en"])
        self.assertEqual(s.outcome, "hangup")

    def test_number_override_closed_without_times(self):
        ctl = FakeCtl(["1"])
        run(ctl, override="closed||")
        self.assertEqual(played(ctl)[-1], "closed-en")

    def test_number_override_not_started_or_ended_is_ignored(self):
        for ov in (f"closed|{iso(self.now + timedelta(hours=1))}|", f"closed||{iso(self.now - timedelta(minutes=1))}",
                   "lunch||", "closed|not-a-time|"):
            ctl = FakeCtl(["1", "0"], answer=True)
            run(ctl, override=ov)
            self.assertEqual(played(ctl), ["language-en", "main-en"], ov)

    def test_shared_schedule_override_with_a_start(self):
        d = json.loads(json.dumps(DEFINITION))
        d["schedules"]["hours"]["override"] = {"mode": "closed", "from": iso(self.now - timedelta(minutes=5)),
                                               "until": iso(self.now + timedelta(hours=2))}
        write_flow(d)
        ctl = FakeCtl(["1"])
        run(ctl)
        self.assertEqual(played(ctl)[-1], "closed-en")

    def test_schedule_state_override_window(self):
        sch = dict(ALWAYS, override={"mode": "holiday", "from": "2030-01-01T00:00:00Z", "until": "2030-01-02T00:00:00Z"})
        self.assertEqual(ivr.schedule_state(sch, datetime(2029, 12, 31, 23, 59, tzinfo=timezone.utc)), "open")
        self.assertEqual(ivr.schedule_state(sch, datetime(2030, 1, 1, 0, 0, tzinfo=timezone.utc)), "holiday")
        self.assertEqual(ivr.schedule_state(sch, datetime(2030, 1, 2, 0, 0, tzinfo=timezone.utc)), "open")

    def test_parse_number_override(self):
        self.assertEqual(ivr.parse_number_override("open|2030-01-01T00:00:00Z|"), {"mode": "open", "from": "2030-01-01T00:00:00Z"})
        self.assertIsNone(ivr.parse_number_override(""))
        self.assertIsNone(ivr.parse_number_override("busy||"))


class Queues(unittest.TestCase):
    def setUp(self):
        write_flow(DEFINITION)

    def test_queue_by_number_returns_to_the_flow_on_timeout(self):
        ctl = FakeCtl(["1", "2"])
        _, s = run(ctl)
        req = ctl.enqueues[0]
        self.assertEqual(req["queue_number"], "8001")
        self.assertNotIn("queue_name", req)
        self.assertEqual(req["on_timeout"], {"type": "ivr", "value": f"{FLOW}:voicemail"})
        self.assertIn(f"uuid_transfer {CALL} zc_ivr_queued XML {DOM}", ctl.api_calls)
        self.assertEqual(len(ctl.media), 1, "queue prompts hook called after a successful enqueue")
        self.assertEqual(s.target, "queue:8001")

    def test_queue_overflow_to_an_extension_after_the_wait(self):
        ctl = FakeCtl(["1", "4"])
        run(ctl)
        self.assertEqual(ctl.enqueues[0]["on_timeout"], {"type": "extension", "value": "1005"})
        self.assertEqual(ctl.enqueues[0]["max_wait_seconds"], 300)

    def test_queue_decides_sends_no_flow_return(self):
        ctl = FakeCtl(["1", "3"])
        run(ctl)
        self.assertNotIn("on_timeout", ctl.enqueues[0])

    def test_full_queue_with_use_queue_overflow_goes_to_the_queue_overflow(self):
        ctl = FakeCtl(["1", "3"], enqueue_reply={"ok": False, "code": "queue_full",
                                                 "fallback": {"type": "extension", "value": "1005"}})
        _, s = run(ctl)
        self.assertEqual(ctl.enqueues[0]["queue_name"], "support")
        self.assertEqual(ctl.transfers, [{"type": "extension", "value": "1005"}])
        self.assertEqual(s.target, "extension:1005")

    def test_full_queue_without_an_overflow_goes_to_on_failure(self):
        ctl = FakeCtl(["1", "3"], enqueue_reply={"ok": False, "code": "queue_full"})
        _, s = run(ctl)
        self.assertEqual(s.target, "voicemail:1000")

    def test_full_queue_with_on_failure_goes_there(self):
        ctl = FakeCtl(["1", "2"], enqueue_reply={"ok": False, "code": "queue_full",
                                                 "fallback": {"type": "extension", "value": "1005"}})
        _, s = run(ctl)
        self.assertEqual(ctl.transfers, [])
        self.assertEqual(s.target, "voicemail:1000")

    def test_no_agents_uses_the_queue_overflow(self):
        ctl = FakeCtl(["1", "2"], enqueue_reply={"ok": False, "code": "no_agents",
                                                 "fallback": {"type": "extension", "value": "1005"}})
        _, s = run(ctl)
        self.assertEqual(ctl.transfers, [{"type": "extension", "value": "1005"}])


class Acceptance3CX(unittest.TestCase):
    """The three source-configuration cases: announcement-only IVR, 60 s timers, option 1 next to 1xxx extensions."""

    def announcement(self, on_no_input):
        d = json.loads(json.dumps(DEFINITION))
        d["start"] = "notice"
        d["nodes"] += [
            {"id": "notice", "type": "collect_dtmf", "mode": "menu", "prompt": rec("closed"), "min_digits": 1,
             "max_digits": 1, "timeout_ms": 1000, "max_attempts": 1, "on_no_input": on_no_input,
             "on_invalid": "notice", "on_failure": on_no_input},
            {"id": "to_main_ivr", "type": "transfer", "to": "8000", "on_failure": "bye"},
        ]
        write_flow(d)

    def reads(self, ctl):
        return [arg for name, arg in ctl.apps if name == "read"]

    def test_announcement_waits_one_second_then_goes_to_another_ivr(self):
        self.announcement("to_main_ivr")
        ctl = FakeCtl([""])
        _, s = run(ctl, number="8060")
        self.assertEqual(played(ctl), ["closed-en"])
        self.assertTrue(self.reads(ctl)[0].endswith(" zc_ivr_digit 1000 #"), self.reads(ctl))
        self.assertIn(f"uuid_transfer {CALL} 8000 XML {DOM}", ctl.api_calls)
        self.assertEqual((s.outcome, s.target), ("transferred", "8000"))

    def test_announcement_repeats_on_any_key(self):
        self.announcement("to_main_ivr")
        ctl = FakeCtl(["5", "#", ""])
        _, s = run(ctl)
        self.assertEqual(played(ctl), ["closed-en", "closed-en", "closed-en"])
        self.assertEqual(s.target, "8000")

    def test_announcement_that_ends_the_call(self):
        self.announcement("bye")
        ctl = FakeCtl(["3", ""])
        _, s = run(ctl, language="ar")
        self.assertEqual(played(ctl), ["closed-ar", "closed-ar"])
        self.assertEqual(s.outcome, "hangup")

    def test_sixty_second_no_input_timer(self):
        d = json.loads(json.dumps(DEFINITION))
        next(n for n in d["nodes"] if n["id"] == "main")["timeout_ms"] = 60000
        write_flow(d)
        ctl = FakeCtl(["1", "0"], answer=True)
        run(ctl)
        self.assertTrue(self.reads(ctl)[1].endswith(" zc_ivr_digit 60000 #"), self.reads(ctl))

    def test_option_one_with_a_pause_goes_to_the_option(self):
        write_flow(DEFINITION)
        ctl = FakeCtl(["1", "1", "1"], answer=True)  # English; main: 1 then the inter-digit wait; sales: 1
        _, s = run(ctl)
        self.assertEqual(played(ctl), ["language-en", "main-en", "sales-en"])
        self.assertEqual(s.target, "extension:1001")

    def test_four_digits_starting_with_one_dial_the_extension(self):
        write_flow(DEFINITION)
        ctl = FakeCtl(["1", "1005"], answer=True)
        _, s = run(ctl)
        self.assertEqual(played(ctl), ["language-en", "main-en"])
        self.assertEqual(s.target, "extension:1005")


if __name__ == "__main__":
    unittest.main()
