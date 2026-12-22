"""Unit tests for queue announcements (ADR 0005 section 14): place in line, expected wait, the built-in message and
several comfort recordings, in Arabic and English. Fake event socket and fake ACD; synthetic calls only.
"""
import asyncio
from pathlib import Path
import unittest
from unittest import mock

import queueannounce as qa
from test_queue_parity import CALL, TID, TMP, Base, pc, wav

FS = "/etc/freeswitch/zen/queue"


class Phrases(unittest.TestCase):
    def test_wait_is_rounded_up(self):
        for secs, name in ((0, "wait-lt1"), (59, "wait-lt1"), (60, "wait-1"), (61, "wait-2"), (600, "wait-10"),
                           (601, "wait-15"), (1500, "wait-25"), (3600, "wait-60"), (3601, "wait-gt60")):
            self.assertEqual(qa.wait_phrase(secs), name, secs)
        self.assertEqual((qa.position_phrase(1), qa.position_phrase(20), qa.position_phrase(21)),
                         ("position-1", "position-20", "position-many"))

    def test_languages(self):
        self.assertEqual(qa.languages(["ar-SA", "en"], False), ["ar"])
        self.assertEqual(qa.languages(["fr", "ar"], True), ["ar", "en"])
        self.assertEqual(qa.languages(["en"], True), ["en", "ar"])
        self.assertEqual(qa.languages(["fr"], False), ["en"])

    def test_no_estimate_and_worse_place_are_left_out(self):
        ann = {"position": True, "wait": True}
        self.assertEqual(qa.phrases(ann, {"position": 2, "expected_wait_seconds": None}), ["position-2"])
        self.assertEqual(qa.phrases(ann, {"position": 4, "expected_wait_seconds": 90}, 3), ["wait-2"])
        self.assertEqual(qa.phrases({"hold_message": True}, {}), ["hold"])

    def test_every_phrase_ships_in_both_languages(self):
        root = Path(__file__).resolve().parent.parent / "pbx-provisioner" / "sounds"
        for lang in qa.LANGUAGES:
            for name in qa.names():
                f = root / lang / "queue" / f"{name}.wav"
                self.assertTrue(f.exists(), f)
                self.assertGreater(pc.wav_seconds(f), 0.6, f)


class Announce(Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        root = Path(TMP) / "queue"
        for p in (mock.patch.object(pc, "SOUNDS_DIR", (root / "sounds", FS + "/sounds")),
                  mock.patch.object(pc, "wav_seconds", lambda _p: 0.01)):
            p.start()
            self.addCleanup(p.stop)
        for lang in qa.LANGUAGES:
            for name in qa.names():
                wav(root / "sounds" / lang / "queue" / f"{name}.wav", 0.01)
        for name in ("one", "two"):
            wav(root / "prompts" / TID / "en" / f"{name}.wav", 0.01)
        self.places = []
        self.asked = []

        async def request(tid, action, data, corr):
            self.asked.append((tid, action, data))
            return self.places.pop(0) if self.places else {"ok": False, "code": "not_waiting"}
        self.ctl.queue_request = request

    def played(self):
        return [c.split("playback::")[1][:-len(" aleg")] for c in self.esl.sent("uuid_broadcast")]

    async def media(self, wait=0.15, **m):
        self.assertEqual(await self.ctl.queue_media(TID, CALL, {"media": m}), {"ok": True})
        await asyncio.sleep(wait)

    async def test_position_and_wait_in_both_languages(self):
        self.places = [{"ok": True, "status": "waiting", "position": 3, "expected_wait_seconds": 200}]
        await self.media(languages=["ar", "en"], announce={"position": True, "wait": True, "hold_message": False,
                                                           "interval_seconds": 0, "languages": "both"})
        p = FS + "/sounds"
        self.assertEqual(self.played(), [f"file_string://{p}/ar/queue/position-3.wav!{p}/ar/queue/wait-4.wav"
                                         f"!{p}/en/queue/position-3.wav!{p}/en/queue/wait-4.wav"])
        self.assertEqual(self.asked, [(TID, "position", {"call_id": CALL})])

    async def test_waits_while_a_phone_rings_and_stops_when_the_caller_left(self):
        self.places = [{"ok": True, "status": "offered", "position": 1, "expected_wait_seconds": None}, None,
                       {"ok": True, "status": "waiting", "position": 1, "expected_wait_seconds": 20}]
        with mock.patch.object(pc, "ANNOUNCE_RETRY_S", 0.02):
            await self.media(languages=["en"], announce={"position": True, "wait": True, "interval_seconds": 0})
        p = FS + "/sounds/en/queue"
        self.assertEqual(self.played(), [f"file_string://{p}/position-1.wav!{p}/wait-lt1.wav"])
        self.esl.cmds.clear()
        await self.media(languages=["en"], announce={"position": True, "interval_seconds": 20})  # now not_waiting
        self.assertEqual(self.played(), [])
        self.assertTrue(self.ctl.qmedia[CALL]["task"].done())

    async def test_message_needs_no_acd(self):
        await self.media(languages=["en"], announce={"hold_message": True, "interval_seconds": 0})
        self.assertEqual((self.played(), self.asked), ([FS + "/sounds/en/queue/hold.wav"], []))

    async def test_comfort_recordings_take_turns_after_the_announcement(self):
        self.places = [{"ok": True, "status": "waiting", "position": 2, "expected_wait_seconds": None}]
        await self.media(languages=["en"], comfort_prompt="one", comfort_prompts=["two"], comfort_interval_seconds=0,
                         announce={"position": True, "interval_seconds": 0})
        self.assertEqual([x.rsplit("/", 1)[-1] for x in self.played()], ["position-2.wav", "one.wav", "two.wav"])

    async def test_an_answer_stops_the_announcement(self):
        self.places = [{"ok": True, "status": "waiting", "position": 2, "expected_wait_seconds": 60}]
        with mock.patch.object(pc, "wav_seconds", lambda _p: 5.0):
            await self.media(0.05, languages=["en"], announce={"position": True, "interval_seconds": 20})
        await self.ctl.stop_queue_media(CALL)
        self.assertEqual(self.esl.sent("uuid_break"), [f"uuid_break {CALL}"])


if __name__ == "__main__":
    unittest.main()
