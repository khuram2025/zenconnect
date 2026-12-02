"""Turn-taking rules: end of turn, backchannels, yes/no answers and emergency words.

These are deterministic, language-aware rules over the live transcript. They decide *when* the
agent may speak; the model never decides that. A learned end-of-turn model can replace
`EndOfTurnPolicy.silence_needed_ms` later without changing the session.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass

_AR_DIACRITICS = re.compile(r"[ؐ-ًؚ-ٰٟۖ-ۭـ]")
_PUNCT = re.compile(r"[^\w\s']", re.UNICODE)


def fold(text: str) -> str:
    """Lower-case, strip Arabic diacritics and tatweel, unify alef/ya/ta marbuta, drop punctuation."""
    t = unicodedata.normalize("NFKC", text).lower()
    t = _AR_DIACRITICS.sub("", t)
    t = t.translate(str.maketrans({"أ": "ا", "إ": "ا", "آ": "ا", "ى": "ي", "ة": "ه", "ؤ": "و", "ئ": "ي"}))
    t = t.replace("-", " ")
    t = _PUNCT.sub(" ", t)
    return " ".join(t.split())


def _folded(words: set[str]) -> set[str]:
    return {fold(w) for w in words}


BACKCHANNELS = {
    "en": _folded(
        {"uh-huh", "uh huh", "mm-hmm", "mhm", "mm", "hmm", "okay", "ok", "yeah", "yep", "right", "sure",
         "i see", "got it", "alright", "all right", "ah", "oh", "uh", "um", "yes", "aha", "cool"}
    ),
    "ar": _folded(
        {"اه", "آه", "ايوه", "أيوه", "ايوا", "نعم", "تمام", "طيب", "اوكي", "أوكي", "صح", "ايه", "إيه", "مم",
         "ماشي", "زين", "اكيد", "أكيد", "فاهم", "مفهوم", "يب", "اها", "اوه"}
    ),
}

# Words after which a speaker is usually not finished ("I want to pay and ...").
CONTINUATIONS = {
    "en": _folded(
        {"and", "but", "so", "or", "because", "the", "a", "an", "my", "is", "to", "of", "for", "with",
         "um", "uh", "er", "like", "then", "if", "that", "which", "about", "your", "our", "i'm", "it's"}
    ),
    "ar": _folded(
        {"و", "او", "أو", "لكن", "بس", "يعني", "عشان", "لان", "لأن", "اللي", "الذي", "في", "من", "على", "الى",
         "إلى", "مع", "اذا", "إذا", "امم", "اه", "ثم", "حتى", "عن", "رقم"}
    ),
}

YES = {
    "en": _folded({"yes", "yeah", "yep", "correct", "that's right", "right", "confirm", "i confirm", "sure",
                   "go ahead", "please do", "ok", "okay", "yes please"}),
    "ar": _folded({"نعم", "ايوه", "أيوه", "ايوا", "اكيد", "أكيد", "صحيح", "صح", "تمام", "موافق", "أوافق",
                   "اوافق", "اي", "ايه", "إيه", "اكد", "أكد", "نعم من فضلك", "طيب"}),
}
NO = {
    "en": _folded({"no", "nope", "no thanks", "no thank you", "cancel", "don't", "do not", "stop",
                   "wrong", "that's wrong", "not right"}),
    "ar": _folded({"لا", "لأ", "لا شكرا", "الغي", "ألغي", "إلغاء", "الغاء", "خطأ", "غلط", "مو صحيح",
                   "مش صحيح", "لا تسوي", "وقف"}),
}

EMERGENCY = {
    "en": _folded({"emergency", "ambulance", "call the police", "heart attack", "fire brigade",
                   "someone is dying", "can't breathe", "cannot breathe"}),
    "ar": _folded({"طوارئ", "طواريء", "اسعاف", "إسعاف", "الشرطة", "النجدة", "حريق", "نوبة قلبية",
                   "ما اقدر اتنفس", "لا أستطيع التنفس"}),
}

HUMAN_REQUEST = {
    "en": _folded({"agent", "human", "real person", "operator", "representative", "talk to someone",
                   "speak to someone", "customer service", "a person"}),
    "ar": _folded({"موظف", "موظفه", "شخص", "انسان", "إنسان", "خدمة العملاء", "اكلم احد", "أكلم أحد",
                   "ابي اكلم", "أبغى أكلم", "اريد التحدث"}),
}


def _phrases_in(text: str, phrases: set[str]) -> bool:
    t = f" {fold(text)} "
    return any(f" {p} " in t for p in phrases)


def _langs(lang: str | None) -> list[str]:
    base = (lang or "en").split("-")[0]
    return [base] + [x for x in ("en", "ar") if x != base]


def is_backchannel(text: str, lang: str | None = None) -> bool:
    """True for short acknowledgements that should not interrupt the agent ("uh-huh", "تمام")."""
    t = fold(text)
    if not t:
        return True  # noise with no words is never a reason to stop talking
    words = t.split()
    if len(words) > 3:
        return False
    for lg in _langs(lang):
        bc = BACKCHANNELS.get(lg, set())
        if t in bc or all(w in bc for w in words):
            return True
    return False


def yes_no(text: str, lang: str | None = None) -> bool | None:
    """Deterministic yes/no for confirmations. None when unclear (the caller is asked again)."""
    t = fold(text)
    if not t:
        return None
    for lg in _langs(lang):
        if t in NO.get(lg, set()) or (len(t.split()) <= 4 and _phrases_in(t, NO.get(lg, set()))):
            return False
    for lg in _langs(lang):
        if t in YES.get(lg, set()) or (len(t.split()) <= 4 and _phrases_in(t, YES.get(lg, set()))):
            return True
    return None


def is_emergency(text: str) -> bool:
    return any(_phrases_in(text, EMERGENCY[lg]) for lg in EMERGENCY)


def asks_for_human(text: str) -> bool:
    t = fold(text)
    if len(t.split()) > 12:
        return False
    return any(_phrases_in(t, HUMAN_REQUEST[lg]) for lg in HUMAN_REQUEST)


@dataclass
class EndOfTurnPolicy:
    """How much trailing silence ends the caller's turn, given what they have said so far."""

    base_ms: int = 550
    complete_ms: int = 350  # clear questions and short answers
    incomplete_ms: int = 1300  # trailing "and", "يعني", "um"
    no_text_ms: int = 900  # VAD heard speech but STT has no words yet

    def silence_needed_ms(self, text: str, lang: str | None = None) -> int:
        t = fold(text)
        if not t:
            return self.no_text_ms
        last = t.split()[-1]
        for lg in _langs(lang):
            if last in CONTINUATIONS.get(lg, set()):
                return self.incomplete_ms
        raw = text.strip()
        if raw.endswith(("?", "؟", ".", "!")):
            return self.complete_ms
        if yes_no(t, lang) is not None or re.fullmatch(r"[\d\s]+", t):
            return self.complete_ms
        return self.base_ms
