"""Which language the caller is speaking, and when to follow a switch (build plan P5-07).

Two signals: the recognizer's language label for the utterance (when it gives one) and the words themselves.
The words win when they are clear: a recognizer only writes Arabic letters when it decoded Arabic, and Gulf
callers type or are transcribed in "Arabizi" (Arabic in Latin letters with digits for sounds, "a3ref", "7abibi").
Short words both groups use ("ok", "thank you", "yalla", "inshallah") never switch alone.

`LanguageTracker.observe` takes each finished caller utterance and returns the new language when the call should
switch: at once on a clear utterance (so the reply to it is already in the new language), on the first telling
utterance of a call whose language was not known (greetings and "ok" do not count), or after two weak ones in a row. The same rules run for messaging in
services/channels (core/language.go); both are checked against tests/data/language/calls.jsonl.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

_ARABIC = re.compile(r"[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]")
_WORD = re.compile(r"[\w']+", re.UNICODE)
_LATIN_WORD = re.compile(r"^[a-z0-9']+$")

# Said by Arabic and English speakers alike, or too short to tell: never a reason to switch on their own.
SHARED = frozenset("""
ok okay okey k yes yeah yep yup no nope hi hello hey bye goodbye thanks thank you thx sorry please alright right
fine sure mm mmm hmm uh um ah oh huh wow cool great good
yalla yallah inshallah insha'allah inshalla mashallah habibi habibti khalas khalaas wallah wallahi
salam salaam assalam assalamu alaikum alaykum aleikum shukran
اوكي اوك أوكي اوكيه باي هلو هاي سوري ثانكس ثانك يو نعم لا ايوه أيوه ايوا اي طيب تمام شكرا شكراً مرحبا أهلا اهلا
هلا يلا خلاص والله اوه امم
""".split())

# Arabizi: common Gulf/Levantine/Egyptian words written in Latin letters (lower case).
ARABIZI = frozenset("""
shokran alhamdulillah hamdullah
abi abgha abga abghy aby ana enta inta inti ente anta shlonak shlonik shlon kifak kifik keefak kif keef ezayak
izzayak zain zein zen tamam la2 aiwa aywa eywa na3am naam ahlan marhaba mar7aba ma3 mafi ba3d bukra bokra
ya3ni yaani yani 3ndi 3andi 3indi mumkin momkin mmkn lazim lazem wayed wajed kthir kteer ktir shwaya shway
leish laish lesh wesh waish shu shou eish esh 3shan 3ashan alshan ams lyom elyom el youm alyoum hal7in
7abibi 7abibti a3ref a3rf ba3rf bas fein wain wen weyn feen keda kida hada hatha hadha hathi hadhi
masa sabah sba7 el il fatoora fatura ghalya ghali ghalia marra mara hal wala 3la 3ala 7ag 7agi haqi hagi mal6i mali ga3ed akalim akallim akalem mowadhaf mowazaf muwazzaf maw3ed mow3ed a7jez ab7ath
""".split())

# Frequent English function words: real English has several of these, Arabizi rarely does.
ENGLISH = frozenset("""
the a an is are was were be been am i you he she it we they my your his her our their me him us them this that
these those to of in on at for with from by about as into over after before and or but not do does did have has
had will would can could should may might must what when where why how which who there here want need like
know get got make go going please help account order payment bill card number phone call problem issue
""".split())

_ARABIZI_DIGIT = re.compile(r"^[a-z]*[235679][a-z]+$|^[a-z]+[235679]$")  # "a3ref", "7abibi", "la2"
_TEXT_SPEAK = frozenset({"2day", "2morrow", "2nite", "2night", "b4", "4u", "gr8", "l8r", "m8"})


@dataclass(frozen=True)
class Detection:
    """What the words say: a language (or None), how clearly (0-1), how many words, and why."""
    lang: str | None
    strength: float
    words: int
    kind: str  # "script", "arabizi", "words", "mixed", "shared", "none"


def detect(text: str) -> Detection:
    """The language of one utterance or message from its words alone ("ar" or "en")."""
    words = [w.lower() for w in _WORD.findall(text) if not w.isdigit()]
    if not words:
        return Detection(None, 0.0, 0, "none")
    if all(w in SHARED for w in words):
        if any(_ARABIC.search(w) for w in words):
            # "تمام", "اوكي": short, but a recognizer only writes Arabic letters when it heard Arabic.
            return Detection("ar", 0.5, len(words), "script")
        return Detection(None, 0.0, len(words), "shared")  # "ok", "thank you", "inshallah": either language
    ar_words = [w for w in words if _ARABIC.search(w)]
    lat_words = [w for w in words if not _ARABIC.search(w)]
    n_ar, n_lat = len(ar_words), len(lat_words)
    # Words that carry the language: shared fillers and greetings are left out of the count.
    ar_real = [w for w in ar_words if w not in SHARED]
    lat_real = [w for w in lat_words if w not in SHARED]
    if n_ar and not n_lat:
        return Detection("ar", 1.0 if len(ar_real) >= 2 else 0.7, len(words), "script")
    if n_lat and not n_ar:
        arabizi = [w for w in lat_words if _LATIN_WORD.match(w) and w not in _TEXT_SPEAK
                   and (w in ARABIZI or _ARABIZI_DIGIT.match(w))]
        english = [w for w in lat_real if w in ENGLISH]
        if len(arabizi) >= 2 and len(arabizi) > len(english) and len(arabizi) * 10 >= len(lat_words) * 4:
            return Detection("ar", 0.9 if len(arabizi) >= 3 else 0.6, len(words), "arabizi")
        if len(arabizi) == 1 and not english and len(lat_real) <= 2:
            return Detection("ar", 0.4, len(words), "arabizi")
        # Latin letters without one common English word ("leish el fatoora"?) are not clearly English.
        strength = (1.0 if len(lat_real) >= 2 else 0.7) if english or len(lat_real) < 3 else 0.6
        return Detection("en", strength, len(words), "words")
    # Code-switched: "ابي اغير الـ password حقي" is Arabic with an English word, and the other way round.
    a, b = len(ar_real), len(lat_real)
    if a == b:
        return Detection("ar" if n_ar >= n_lat else "en", 0.4, len(words), "mixed")
    lang = "ar" if a > b else "en"
    share = max(a, b) / (a + b)
    strength = 0.4 + 0.6 * (share - 0.5) * 2 + (0.2 if max(a, b) >= 3 else 0.0)
    return Detection(lang, round(min(strength, 1.0), 2), len(words), "mixed")


LABEL_WEIGHT = 0.6  # the recognizer's language label, next to the words' 0-1
SHARED_LABEL = 0.2  # its label on "ok" or "hello" alone: below WEAK, so never a switch


def fuse(det: Detection, label: str | None, languages: list[str]) -> tuple[str | None, float]:
    """One utterance's language and the evidence for it (0 to 1.6), from the words and the recognizer label."""
    score: dict[str, float] = {}
    if det.lang:
        score[det.lang] = score.get(det.lang, 0.0) + det.strength
    base = (label or "").split("-")[0].lower()
    if base in languages:
        # A label against the words is a recognizer slip when the words are clear: Arabic letters (a
        # recognizer only writes them when it decoded Arabic) or a sentence of four or more clear words.
        slip = det.lang is not None and base != det.lang and (
            det.kind == "script" or (det.kind == "mixed" and det.lang == "ar")
            or (det.strength >= 0.8 and det.words >= 4))
        if not slip:
            score[base] = score.get(base, 0.0) + (SHARED_LABEL if det.kind == "shared" else LABEL_WEIGHT)
    score = {k: v for k, v in score.items() if k in languages}
    if not score:
        return None, 0.0
    best = max(score, key=lambda k: score[k])
    other = sum(v for k, v in score.items() if k != best)
    return best, round(score[best] - other, 2)


STRONG = 0.9   # switch at once
OPENING = 0.5  # enough to pick the language on the first utterance of a call
WEAK = 0.25    # counts toward a switch on the next utterance


class LanguageTracker:
    """Follows the caller's language across a call. `known` is True when the call came with a language
    (an IVR choice, a campaign, a transfer) so the first utterance needs clear evidence like any other."""

    def __init__(self, languages: list[str], initial: str, *, known: bool = False):
        self.languages = [x.split("-")[0].lower() for x in languages] or [initial]
        self.lang = initial
        self.known = known
        self.settled = known
        self.utterances = 0
        self._pending: str | None = None
        self.last: dict[str, object] = {}

    def observe(self, text: str, label: str | None = None) -> str | None:
        """Take one finished caller utterance; return the new language when the call switches."""
        det = detect(text)
        lang, ev = fuse(det, label, self.languages)
        opening = not self.settled  # nothing clear heard yet ("hello", "ok" do not settle it)
        self.utterances += 1
        self.last = {"lang": lang, "evidence": ev, "basis": det.kind, "words": det.words, "label": label}
        if lang is not None and ev >= OPENING:
            self.settled = True
        if lang is None or lang == self.lang:
            self._pending = None
            return None
        clear = ev >= STRONG and det.kind != "shared" and det.words >= 2  # one word alone waits for the next
        if clear or (opening and ev >= OPENING) or (self._pending == lang and ev >= WEAK):
            self._pending = None
            self.lang = lang
            return lang
        self._pending = lang if ev >= WEAK else None
        return None
