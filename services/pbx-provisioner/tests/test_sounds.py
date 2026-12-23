"""The spoken prompts are complete and match their texts (sounds/build.py makes them)."""
import os
import pathlib
import sys
import tempfile
import unittest
import wave
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent.parent / "sounds"
sys.path.insert(0, str(HERE))
import build  # noqa: E402
from test_edge_reload import pp  # noqa: E402  (pbx_provisioner without its network packages)


class Sounds(unittest.TestCase):
    def test_every_text_has_its_recording(self):
        self.assertEqual([rel for rel, _, _ in build.stale()], [], "run sounds/build.py")

    def test_both_languages_have_the_same_prompts(self):
        names = {}
        for lang, group, name, _ in build.wanted():
            if group == "voicemail":
                continue  # English voicemail is FreeSWITCH's own
            names.setdefault(lang, set()).add((group, name))
        self.assertEqual(names["ar"], names["en"])

    def test_format(self):
        for f in HERE.glob("*/*/*.wav"):
            with wave.open(str(f)) as w:
                self.assertEqual((w.getnchannels(), w.getsampwidth(), w.getframerate()), (1, 2, 16000), f)
                self.assertGreater(w.getnframes(), 1600, f)

    def test_installed_once_and_kept_in_step(self):
        with tempfile.TemporaryDirectory() as d:
            src, out = pathlib.Path(d, "src"), pathlib.Path(d, "out")
            for name in ("ar/num/1.wav", "en/num/1.wav"):
                (src / name).parent.mkdir(parents=True)
                (src / name).write_bytes(b"one")
            (src / "ar/num/made-from.json").write_text("{}")
            with mock.patch.object(pp, "OUT", out):
                self.assertEqual(pp.sync_sounds(src), 2)
                self.assertEqual(pp.sync_sounds(src), 0)
                (src / "ar/num/1.wav").write_bytes(b"new")
                (src / "en/num/1.wav").unlink()
                self.assertEqual(pp.sync_sounds(src), 1)
            files = sorted(f.relative_to(out).as_posix() for f in out.rglob("*") if f.is_file())
            self.assertEqual(files, ["sounds/ar/num/1.wav"])
            self.assertEqual((out / files[0]).read_bytes(), b"new")
            if os.name == "posix":  # FreeSWITCH and pbx-control run as other users
                self.assertEqual((out / files[0]).stat().st_mode & 0o777, 0o644)


if __name__ == "__main__":
    unittest.main()
