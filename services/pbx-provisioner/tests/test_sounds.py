"""The spoken prompts are complete and match their texts (sounds/build.py makes them)."""
import pathlib
import sys
import unittest
import wave

HERE = pathlib.Path(__file__).resolve().parent.parent / "sounds"
sys.path.insert(0, str(HERE))
import build  # noqa: E402


class Sounds(unittest.TestCase):
    def test_every_text_has_its_recording(self):
        self.assertEqual([rel for rel, _, _ in build.stale()], [], "run sounds/build.py")

    def test_both_languages_have_the_same_prompts(self):
        names = {}
        for lang, group, name, _ in build.wanted():
            names.setdefault(lang, set()).add((group, name))
        self.assertEqual(names["ar"], names["en"])

    def test_format(self):
        for f in HERE.glob("*/*/*.wav"):
            with wave.open(str(f)) as w:
                self.assertEqual((w.getnchannels(), w.getsampwidth(), w.getframerate()), (1, 2, 16000), f)
                self.assertGreater(w.getnframes(), 1600, f)


if __name__ == "__main__":
    unittest.main()
