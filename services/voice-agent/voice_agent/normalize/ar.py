"""Arabic (Modern Standard) spoken forms.

Numbers are written out in words so small local TTS models never have to guess how to read
digits. Grammar is simplified on purpose and must be reviewed by a native speaker per dialect
before launch (plan task 3.x "numbers, dates and currencies spoken correctly"):
- cardinals are nominative; years in dates use the oblique form ("ألفين وستة وعشرين");
- counted nouns follow the usual rules for 1, 2, 3-10, 11-99 and round hundreds; for 101, 102,
  ... the singular is used ("مائة وواحد درهم"), which is common in speech;
- feminine counted nouns (هللة، روبية، دقيقة) take the reversed gender for 3-10.
"""

from __future__ import annotations

UNITS_M = ["صفر", "واحد", "اثنان", "ثلاثة", "أربعة", "خمسة", "ستة", "سبعة", "ثمانية", "تسعة", "عشرة"]
UNITS_F = ["صفر", "واحدة", "اثنتان", "ثلاث", "أربع", "خمس", "ست", "سبع", "ثماني", "تسع", "عشر"]
TENS = ["", "عشرة", "عشرون", "ثلاثون", "أربعون", "خمسون", "ستون", "سبعون", "ثمانون", "تسعون"]
HUNDREDS = ["", "مائة", "مائتان", "ثلاثمائة", "أربعمائة", "خمسمائة", "ستمائة", "سبعمائة", "ثمانمائة",
            "تسعمائة"]
# scale: (value, singular, dual, plural 3-10, accusative singular 11-99)
SCALES = [
    (10**9, "مليار", "ملياران", "مليارات", "ملياراً"),
    (10**6, "مليون", "مليونان", "ملايين", "مليوناً"),
    (1000, "ألف", "ألفان", "آلاف", "ألفاً"),
]

DIGITS = ["صفر", "واحد", "اثنان", "ثلاثة", "أربعة", "خمسة", "ستة", "سبعة", "ثمانية", "تسعة"]

MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر",
          "نوفمبر", "ديسمبر"]

DAY_ORDINALS = [
    "", "الأول", "الثاني", "الثالث", "الرابع", "الخامس", "السادس", "السابع", "الثامن", "التاسع", "العاشر",
    "الحادي عشر", "الثاني عشر", "الثالث عشر", "الرابع عشر", "الخامس عشر", "السادس عشر", "السابع عشر",
    "الثامن عشر", "التاسع عشر", "العشرون", "الحادي والعشرون", "الثاني والعشرون", "الثالث والعشرون",
    "الرابع والعشرون", "الخامس والعشرون", "السادس والعشرون", "السابع والعشرون", "الثامن والعشرون",
    "التاسع والعشرون", "الثلاثون", "الحادي والثلاثون",
]

HOURS_F = ["الثانية عشرة", "الواحدة", "الثانية", "الثالثة", "الرابعة", "الخامسة", "السادسة", "السابعة",
           "الثامنة", "التاسعة", "العاشرة", "الحادية عشرة"]

# counted noun forms: (singular, dual, plural, accusative singular, feminine?)
NOUNS = {
    "dirham": ("درهم", "درهمان", "دراهم", "درهماً", False),
    "fils": ("فلس", "فلسان", "فلوس", "فلساً", False),
    "riyal": ("ريال", "ريالان", "ريالات", "ريالاً", False),
    "halala": ("هللة", "هللتان", "هللات", "هللة", True),
    "baisa": ("بيسة", "بيستان", "بيسات", "بيسة", True),
    "dinar": ("دينار", "ديناران", "دنانير", "ديناراً", False),
    "dollar": ("دولار", "دولاران", "دولارات", "دولاراً", False),
    "cent": ("سنت", "سنتان", "سنتات", "سنتاً", False),
    "euro": ("يورو", "يورو", "يورو", "يورو", False),
    "pound": ("جنيه", "جنيهان", "جنيهات", "جنيهاً", False),
    "penny": ("بنس", "بنسان", "بنسات", "بنساً", False),
    "rupee": ("روبية", "روبيتان", "روبيات", "روبية", True),
    "paisa": ("بيسة", "بيستان", "بيسات", "بيسة", True),
    "piastre": ("قرش", "قرشان", "قروش", "قرشاً", False),
    "minute": ("دقيقة", "دقيقتان", "دقائق", "دقيقة", True),
}

CURRENCIES = {
    "AED": ("dirham", "fils", 100), "SAR": ("riyal", "halala", 100), "QAR": ("riyal", "dirham", 100),
    "OMR": ("riyal", "baisa", 1000), "KWD": ("dinar", "fils", 1000), "BHD": ("dinar", "fils", 1000),
    "USD": ("dollar", "cent", 100), "EUR": ("euro", "cent", 100), "GBP": ("pound", "penny", 100),
    "PKR": ("rupee", "paisa", 100), "INR": ("rupee", "paisa", 100), "EGP": ("pound", "piastre", 100),
}

LETTERS = {
    "a": "إيه", "b": "بي", "c": "سي", "d": "دي", "e": "إي", "f": "إف", "g": "جي", "h": "إتش", "i": "آي",
    "j": "جيه", "k": "كيه", "l": "إل", "m": "إم", "n": "إن", "o": "أو", "p": "بي", "q": "كيو", "r": "آر",
    "s": "إس", "t": "تي", "u": "يو", "v": "في", "w": "دبليو", "x": "إكس", "y": "واي", "z": "زد",
}
SYMBOLS = {"@": "آت", ".": "نقطة", "-": "شرطة", "_": "شرطة سفلية", "+": "زائد", "/": "سلاش", "#": "هاش"}

COMMA = "، "

WORDS = {"at": "آت", "dot": "نقطة", "plus": "زائد", "and": "و", "minus": "سالب"}

_OBLIQUE = {"اثنان": "اثنين", "اثنتان": "اثنتين", "مائتان": "مائتين", "ألفان": "ألفين", "مليونان": "مليونين",
            "ملياران": "مليارين"}


def _under_100(n: int, fem: bool) -> str:
    units = UNITS_F if fem else UNITS_M
    if n <= 10:
        return units[n]
    if n == 11:
        return "إحدى عشرة" if fem else "أحد عشر"
    if n == 12:
        return "اثنتا عشرة" if fem else "اثنا عشر"
    if n < 20:
        return f"{units[n - 10]} {'عشرة' if fem else 'عشر'}"
    t, o = divmod(n, 10)
    return f"{units[o]} و{TENS[t]}" if o else TENS[t]


def _under_1000(n: int, fem: bool) -> str:
    h, r = divmod(n, 100)
    parts = []
    if h:
        parts.append(HUNDREDS[h])
    if r:
        parts.append(_under_100(r, fem))
    return " و".join(parts)


_NUMBER_WORDS = set(UNITS_M) | set(UNITS_F) | set(TENS) | set(HUNDREDS) | set(_OBLIQUE) | {"اثنا", "اثنتا"}


def _oblique_word(w: str) -> str:
    pre, core = ("و", w[1:]) if w.startswith("و") and w[1:] in _NUMBER_WORDS else ("", w)
    if core in _OBLIQUE:
        core = _OBLIQUE[core]
    elif core in TENS and core.endswith("ون"):
        core = core[:-2] + "ين"
    elif core == "اثنا":
        core = "اثني"
    elif core == "اثنتا":
        core = "اثنتي"
    return pre + core


def cardinal(n: int, fem: bool = False, oblique: bool = False) -> str:
    if n < 0:
        return "سالب " + cardinal(-n, fem, oblique)
    if n == 0:
        return "صفر"
    parts = []
    for value, one, two, plural, acc in SCALES:
        if n >= value:
            q, n = divmod(n, value)
            if q == 1:
                parts.append(one)
            elif q == 2:
                parts.append(two)
            elif 3 <= q <= 10:
                parts.append(f"{cardinal(q)} {plural}")
            elif 11 <= q % 100 <= 99:
                parts.append(f"{cardinal(q)} {acc}")
            else:
                parts.append(f"{cardinal(q)} {one}")
    if n:
        parts.append(_under_1000(n, fem))
    out = " و".join(parts)
    if oblique:
        out = " ".join(_oblique_word(w) for w in out.split(" "))
    return out


def counted(n: int, noun: str) -> str:
    """'n <noun>' with Arabic number-noun agreement."""
    sing, dual, plural, acc, fem = NOUNS[noun]
    if n == 1:
        return f"{sing} {'واحدة' if fem else 'واحد'}"
    if n == 2:
        return dual
    r = n % 100
    # UNITS_M ("ثلاثة") is the form used with masculine nouns, UNITS_F ("ثلاث") with feminine ones.
    num = cardinal(n, fem=fem)
    if 3 <= r <= 10:
        return f"{num} {plural}"
    if 11 <= r <= 99:
        return f"{cardinal(n, fem=fem)} {acc}"
    return f"{cardinal(n, fem=fem)} {sing}"


def ordinal_day(d: int) -> str:
    return DAY_ORDINALS[d] if 1 <= d <= 31 else cardinal(d)


def year(n: int) -> str:
    return cardinal(n, oblique=True)


def decimal(intpart: int, frac: str) -> str:
    return f"{cardinal(intpart)} فاصلة {' '.join(DIGITS[int(d)] for d in frac)}"


def digits(s: str) -> str:
    return " ".join(DIGITS[int(d)] for d in s if d.isdigit())


def money(major: int, minor: int, code: str) -> str:
    major_noun, minor_noun, _ = CURRENCIES[code]
    out = counted(major, major_noun) if major else ""
    if minor:
        m = counted(minor, minor_noun)
        out = f"{out} و{m}" if out else m
    return out or counted(0, major_noun)


def date(y: int | None, m: int, d: int) -> str:
    out = f"{ordinal_day(d)} من {MONTHS[m - 1]}"
    if y is not None:
        out += f" عام {year(y)}"
    return out


def time_of_day(h: int, mi: int) -> str:
    hour = HOURS_F[h % 12]
    if h < 12:
        part = "صباحاً"
    elif h < 18:
        part = "ظهراً" if h < 15 else "عصراً"
    else:
        part = "مساءً"
    if mi == 0:
        mins = ""
    elif mi == 15:
        mins = " والربع"
    elif mi == 30:
        mins = " والنصف"
    else:
        mins = f" و{counted(mi, 'minute')}"
    return f"الساعة {hour}{mins} {part}"


def percent(spoken_number: str) -> str:
    return f"{spoken_number} بالمائة"


def spell(token: str) -> str:
    out = []
    for ch in token:
        lo = ch.lower()
        if ch.isdigit():
            out.append(DIGITS[int(ch)])
        elif lo in LETTERS:
            out.append(LETTERS[lo])
        elif ch in SYMBOLS:
            out.append(SYMBOLS[ch])
    return " ".join(out)
