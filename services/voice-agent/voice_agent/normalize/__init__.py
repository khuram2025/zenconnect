"""Spoken-form normalisation: turn digits, money, dates, phone numbers, IBANs and e-mail addresses
into words before text reaches a TTS engine.

Large cloud TTS voices read most of these correctly; small on-site models (Piper, Kokoro, and
whatever wins the Arabic bake-off) do not. Normalising in the runtime makes every TTS engine read
"AED 1,250.50" as "one thousand two hundred fifty dirhams and fifty fils" (or the Arabic
equivalent), so the result no longer depends on the engine.

    speakable("Your refund of AED 1,250.50 is due on 2026-12-02.", "en")
"""

from __future__ import annotations

import re
from collections.abc import Callable
from types import ModuleType

from . import ar, en

_AR_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹٫٬", "01234567890123456789.,")

_CODE_ALIASES = {
    "$": "USD", "us$": "USD", "usd": "USD", "dollar": "USD", "dollars": "USD", "دولار": "USD",
    "€": "EUR", "eur": "EUR", "euro": "EUR", "euros": "EUR", "يورو": "EUR",
    "£": "GBP", "gbp": "GBP",
    "aed": "AED", "dhs": "AED", "dh": "AED", "dirham": "AED", "dirhams": "AED", "درهم": "AED", "د.إ": "AED",
    "sar": "SAR", "sr": "SAR", "riyal": "SAR", "riyals": "SAR", "ريال": "SAR", "ر.س": "SAR",
    "qar": "QAR", "omr": "OMR", "kwd": "KWD", "bhd": "BHD", "egp": "EGP",
    "pkr": "PKR", "rs": "PKR", "rupee": "PKR", "rupees": "PKR", "روبية": "PKR",
    "inr": "INR", "₹": "INR",
}
_CODES = sorted(_CODE_ALIASES, key=len, reverse=True)
_CODE_RE = "|".join(re.escape(c) for c in _CODES)
_AMOUNT = r"\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?"

_EMAIL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")
_IBAN = re.compile(r"\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b")
_MONEY_PRE = re.compile(rf"(?<![\w.])(?P<code>{_CODE_RE})\s?(?P<amt>{_AMOUNT})(?![\d])", re.IGNORECASE)
_MONEY_POST = re.compile(rf"(?<![\d.,])(?P<amt>{_AMOUNT})\s?(?P<code>{_CODE_RE})(?![\w])", re.IGNORECASE)
_DATE_ISO = re.compile(r"\b(\d{4})-(\d{1,2})-(\d{1,2})\b")
_DATE_SLASH = re.compile(r"\b(\d{1,2})/(\d{1,2})/(\d{4})\b")
_TIME = re.compile(r"\b([01]?\d|2[0-3]):([0-5]\d)(?:\s?(am|pm|AM|PM|a\.m\.|p\.m\.))?(?!\d)")
_PHONE = re.compile(r"(?<![\w.,])(?:\+\d[\d -]{6,}\d|0\d[\d -]{6,}\d|\d{3}[ -]\d{3,4}[ -]\d{3,4})(?![\w.,])")
_PERCENT = re.compile(rf"(?P<n>{_AMOUNT})\s?%")
_ORDINAL = re.compile(r"\b(\d+)(st|nd|rd|th)\b", re.IGNORECASE)
_ALNUM_ID = re.compile(r"\b(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9](?:[A-Z0-9]|-(?=[A-Z0-9])){2,}\b")
_LONG_DIGITS = re.compile(r"(?<![\d,.])\d{5,}(?![\d,.])")
_NUMBER = re.compile(rf"(?<![\w.,])-?(?:{_AMOUNT})(?![\w])")


def _lang_module(lang: str) -> ModuleType:
    return ar if (lang or "en").lower().startswith("ar") else en


def _to_int(s: str) -> int:
    return int(s.replace(",", ""))


def _number_words(m: ModuleType, s: str) -> str:
    s = s.replace(",", "")
    neg = s.startswith("-")
    s = s.lstrip("-")
    if "." in s:
        i, f = s.split(".", 1)
        out = m.decimal(int(i or 0), f)
    else:
        out = m.cardinal(int(s))
    return (m.WORDS["minus"] + " " + out) if neg else out


def _money(m: ModuleType, amt: str, code_raw: str) -> str | None:
    code = _CODE_ALIASES.get(code_raw.lower()) or _CODE_ALIASES.get(code_raw)
    if not code:
        return None
    a = amt.replace(",", "")
    if "." in a:
        major_s, frac = a.split(".", 1)
        units = (en.CURRENCIES[code][4]) if m is en else ar.CURRENCIES[code][2]
        digits_needed = len(str(units)) - 1
        frac = (frac + "000")[:digits_needed]
        minor = int(frac) if frac else 0
    else:
        major_s, minor = a, 0
    return m.money(int(major_s or 0), minor, code)


def _spell_email(m: ModuleType, addr: str) -> str:
    parts = re.split(r"([@._+-])", addr)
    out = []
    for p in parts:
        if not p:
            continue
        if p in m.SYMBOLS:
            out.append(m.SYMBOLS[p])
        elif p.isdigit():
            out.append(m.digits(p))
        else:
            out.append(p.lower())
    return " ".join(out)


def _spell_grouped(m: ModuleType, token: str) -> str:
    groups = token.split() if " " in token else [token[i : i + 4] for i in range(0, len(token), 4)]
    return m.COMMA.join(m.spell(g) for g in groups)


def _phone(m: ModuleType, s: str) -> str:
    plus = s.startswith("+")
    groups = [g for g in re.split(r"[ -]+", s.lstrip("+")) if g]
    words = m.COMMA.join(m.digits(g) for g in groups)
    return f"{m.WORDS['plus']} {words}" if plus else words


def _apply_lexicon(text: str, lexicon: dict[str, str] | None) -> str:
    if not lexicon:
        return text
    for word in sorted(lexicon, key=len, reverse=True):
        text = re.sub(rf"(?<!\w){re.escape(word)}(?!\w)", lexicon[word], text, flags=re.IGNORECASE)
    return text


def speakable(text: str, lang: str = "en", lexicon: dict[str, str] | None = None, date_order: str = "dmy") -> str:
    """Return `text` with numbers, money, dates, times, phone numbers, IBANs and e-mails in words.

    `lexicon` maps words to how they should be said (per-tenant pronunciations, e.g. brand names).
    `date_order` resolves 02/12/2026: "dmy" (Gulf, UK, Pakistan) or "mdy" (US).
    """
    m = _lang_module(lang)
    t = text.translate(_AR_DIGITS)
    t = _apply_lexicon(t, lexicon)

    def sub(rx: re.Pattern[str], fn: Callable[[re.Match[str]], str | None]) -> None:
        nonlocal t

        def repl(mt: re.Match[str]) -> str:
            r = fn(mt)
            return mt.group(0) if r is None else r

        t = rx.sub(repl, t)

    sub(_EMAIL, lambda mt: _spell_email(m, mt.group(0)))
    sub(_IBAN, lambda mt: _spell_grouped(m, mt.group(0)))
    sub(_MONEY_PRE, lambda mt: _money(m, mt.group("amt"), mt.group("code")))
    sub(_MONEY_POST, lambda mt: _money(m, mt.group("amt"), mt.group("code")))

    def iso(mt: re.Match[str]) -> str | None:
        y, mo, d = int(mt.group(1)), int(mt.group(2)), int(mt.group(3))
        return m.date(y, mo, d) if 1 <= mo <= 12 and 1 <= d <= 31 else None

    def slash(mt: re.Match[str]) -> str | None:
        a, b, y = int(mt.group(1)), int(mt.group(2)), int(mt.group(3))
        d, mo = (b, a) if date_order == "mdy" else (a, b)
        return m.date(y, mo, d) if 1 <= mo <= 12 and 1 <= d <= 31 else None

    sub(_DATE_ISO, iso)
    sub(_DATE_SLASH, slash)

    def tm(mt: re.Match[str]) -> str:
        h, mi = int(mt.group(1)), int(mt.group(2))
        ampm = (mt.group(3) or "").lower().replace(".", "")
        if ampm == "pm" and h < 12:
            h += 12
        elif ampm == "am" and h == 12:
            h = 0
        return m.time_of_day(h, mi)

    sub(_TIME, tm)
    sub(_PHONE, lambda mt: _phone(m, mt.group(0)) if len(re.sub(r"\D", "", mt.group(0))) >= 7 else None)
    sub(_PERCENT, lambda mt: m.percent(_number_words(m, mt.group("n"))))
    if m is en:
        sub(_ORDINAL, lambda mt: en.ordinal(int(mt.group(1))))
    else:
        sub(_ORDINAL, lambda mt: ar.ordinal_day(int(mt.group(1))) if 1 <= int(mt.group(1)) <= 31 else None)
    sub(_ALNUM_ID, lambda mt: m.spell(mt.group(0)))
    sub(_LONG_DIGITS, lambda mt: m.digits(mt.group(0)))
    sub(_NUMBER, lambda mt: _number_words(m, mt.group(0)))
    t = t.replace("&", f" {m.WORDS['and']} ")
    return re.sub(r"[ \t]{2,}", " ", t).strip()


__all__ = ["speakable"]
