"""Arabic voicemail and system messages (features.spoken_language, lang/)."""
import os
import pathlib
import re
import shutil
import subprocess
import sys
import unittest
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))
import features  # noqa: E402
import render  # noqa: E402
from test_features import DOM, tenant  # noqa: E402

HERE = pathlib.Path(__file__).resolve().parent.parent
SAY = HERE / "lang" / "zc_say.lua"


def actions(xml, app):
    return [e.get("data") for e in ET.fromstring(xml).iter("action") if e.get("application") == app]


def ext(t, number):
    return next(e for e in t["extensions"] if e["ext"] == number)


class DialPlan(unittest.TestCase):
    def test_nothing_changes_without_arabic(self):
        t = tenant(handled=True)
        plan, users = render.dialplan_xml(t), render.directory_xml(t, {})
        t["language"] = "en"
        ext(t, t["extensions"][0]["ext"])["language"] = "fr"  # no recordings: English
        self.assertEqual((render.dialplan_xml(t), render.directory_xml(t, {})), (plan, users))

    def test_language_is_set_before_every_voicemail(self):
        for shared in (None, 5_000_000_000):
            t = tenant("3cx", handled=True)
            t["language"], t["shared_voicemail_bytes"] = "ar", shared
            seen = 0
            for x in ET.fromstring(render.dialplan_xml(t)).iter("condition"):
                acts = list(x)
                for i, act in enumerate(acts):
                    app, data = act.get("application"), act.get("data") or ""
                    if app == "voicemail" or "vm_deposit.lua" in data:
                        seen += 1
                        before = [b.get("data") for b in acts[:i]]
                        self.assertTrue(any(b and b.startswith("default_language=") for b in before), data)
            self.assertGreater(seen, len(t["extensions"]))

    def test_system_messages(self):
        t = tenant(handled=True)
        t["language"] = "ar"
        for data in actions(render.dialplan_xml(t), "playback"):
            self.assertNotIn(data, features.SYSTEM_SOUNDS)
        for name in features.SYSTEM_SOUNDS.values():
            for lang in ("ar", "en"):
                self.assertTrue((HERE / "sounds" / lang / "system" / f"{name}.wav").exists())

    def test_who_hears_what(self):
        t = tenant(handled=True)
        a, b = t["extensions"][0], t["extensions"][1]
        a["language"] = "ar-SA"
        self.assertEqual((features.owner_language(t, a), features.callers_language(t, a)), ("ar", "en"))
        t["departments"] = [{"id": "d1", "name": "Sales", "members": [b["ext"]], "language": "ar", "pickup_enabled": False}]
        self.assertEqual((features.owner_language(t, b), features.callers_language(t, b)), ("en", "ar"))
        t["departments"].append({"id": "d2", "name": "Help", "members": [b["ext"]], "language": "en", "pickup_enabled": False})
        self.assertEqual(features.callers_language(t, b), "en")  # they disagree: the company's
        t["language"] = "ar"
        self.assertEqual(features.callers_language(t, b), "ar")
        users = ET.fromstring(render.directory_xml(t, {}))
        got = {u.get("id"): {v.get("name"): v.get("value") for v in u.iter("variable")} for u in users.iter("user")}
        self.assertEqual(got[a["ext"]]["zc_lang_owner"], "ar")

    def test_first_language_wins(self):
        def choose(expr, **values):  # what FreeSWITCH's regex API answers for "m:~data~pattern~subst~n"
            data, pattern, subst, _ = re.sub(r"\$\{(\w+)\}", lambda m: values.get(m[1], ""), expr[len("${regex(m:~"):-2]).split("~")
            m = re.search(pattern, data)
            return "".join(m[int(n)] or "" for n in re.findall(r"%(\d)", subst)) if m else ""
        e = features._first("${chosen}", "${box}", "ar", guard=True)
        self.assertEqual(choose(e, zen_languages="1", chosen="en-GB", box="ar"), "en")
        self.assertEqual(choose(e, zen_languages="1", chosen="fr", box="en"), "en")
        self.assertEqual(choose(e, zen_languages="1"), "ar")
        self.assertEqual(choose(e, chosen="ar"), "")  # an image that does not read lang/: FreeSWITCH's English
        self.assertEqual(choose(features._first("${chosen}", "en")), "en")


class Phrases(unittest.TestCase):
    def test_macros_only_pass_harmless_values(self):
        for m in ET.parse(HERE / "lang" / "ar.xml").iter("macro"):
            for i in m.iter("input"):
                for act in i.iter("action"):
                    if "$1" in act.get("data"):
                        for bad in ("1)}${system(id)}", "1 2", "$x", "a;b", ""):
                            hit = re.search(i.get("pattern"), bad)
                            self.assertFalse(hit, (m.get("name"), bad))

    LUA = next((p for p in ("lua5.4", "lua5.3", "lua5.1", "lua", "luajit") if shutil.which(p)), None)

    @unittest.skipUnless(LUA, "no Lua here")
    def test_words(self):
        def say(phrase, value, tz=""):
            code = (f"argv={{'tz={tz}','{phrase}','{value}','S'}} stream={{write=function(_,s) io.write(s) end}} dofile('{SAY}')")
            out = subprocess.run([self.LUA, "-e", code], capture_output=True, text=True, check=True, env={**os.environ, "TZ": "UTC"}).stdout
            return [x.removeprefix("S/").removesuffix(".wav") for x in out.removeprefix("file_string://").split("!")]
        v = lambda *names: ["voicemail/" + n for n in names]  # noqa: E731
        self.assertEqual(say("voicemail_message_count", "0:new"), v("none-new"))
        self.assertEqual(say("voicemail_message_count", "2:saved"), v("two-saved"))
        self.assertEqual(say("voicemail_message_count", "7:urgent-new"), ["voicemail/you-have", "num/7", "voicemail/few-urgent-new"])
        self.assertEqual(say("voicemail_message_count", "23:new"), ["voicemail/you-have", "num/23", "voicemail/many-new"])
        self.assertEqual(say("voicemail_message_count", "250:new"), v("over-hundred"))
        menu = say("voicemail_menu", "1:2:5:#")
        self.assertEqual([x for x in menu if "silence" not in x], ["voicemail/listen-new", "num/1", "voicemail/listen-saved", "num/2",
                         "voicemail/options", "num/5", "voicemail/exit", "voicemail/pound"])
        self.assertNotIn("voicemail/to-email", say("voicemail_listen_file_check", "1:2:7:4:5:6"))
        self.assertIn("voicemail/to-email", say("voicemail_listen_file_check", "1:2:7:4:5:6:mail"))
        self.assertEqual(say("voicemail_say_date", "1700000000")[-3:], v("hour-10", "minute-13", "pm"))
        self.assertEqual(say("voicemail_say_phone_number", "+966")[:3], v("from", "plus") + ["num/9"])
        # every recording the phrases can ask for exists
        have = {f"{g}/{f.stem}" for g in ("num", "voicemail") for f in (HERE / "sounds" / "ar" / g).glob("*.wav")}
        asked = set()
        for kind in ("new", "saved", "urgent-new", "urgent-saved"):
            for n in (0, 1, 2, 3, 10, 11, 99, 100, 101):
                asked.update(say("voicemail_message_count", f"{n}:{kind}"))
        for ack in ("too-small", "deleted", "undeleted", "saved", "emailed", "marked-urgent"):
            asked.update(say("voicemail_ack", ack))
        for m in ET.parse(HERE / "lang" / "ar.xml").iter("macro"):
            for value in ("1:2:3:4:5:6:mail", "5"):
                if m.get("name") not in ("voicemail_ack", "voicemail_message_count", "voicemail_say_message_number"):
                    asked.update(say(m.get("name"), value) if m.get("name") != "voicemail_say_date" or value == "5" else [])
        for i in range(0, 400):
            asked.update(say("voicemail_say_date", str(1700000000 + i * 86400 + i * 61 * 60)) if i % 25 == 0 else [])
        self.assertEqual({x for x in asked if "silence" not in x} - have, set())


if __name__ == "__main__":
    unittest.main()
