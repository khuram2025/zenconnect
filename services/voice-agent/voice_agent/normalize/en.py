"""English spoken forms."""

from __future__ import annotations

ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven",
        "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"]
TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]
SCALES = [(10**12, "trillion"), (10**9, "billion"), (10**6, "million"), (1000, "thousand")]

ORD_IRREG = {"one": "first", "two": "second", "three": "third", "five": "fifth", "eight": "eighth",
             "nine": "ninth", "twelve": "twelfth"}

MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September",
          "October", "November", "December"]

# code -> (major singular, major plural, minor singular, minor plural, minor units per major)
CURRENCIES = {
    "AED": ("dirham", "dirhams", "fils", "fils", 100),
    "SAR": ("riyal", "riyals", "halala", "halalas", 100),
    "QAR": ("riyal", "riyals", "dirham", "dirhams", 100),
    "OMR": ("rial", "rials", "baisa", "baisa", 1000),
    "KWD": ("dinar", "dinars", "fils", "fils", 1000),
    "BHD": ("dinar", "dinars", "fils", "fils", 1000),
    "USD": ("dollar", "dollars", "cent", "cents", 100),
    "EUR": ("euro", "euros", "cent", "cents", 100),
    "GBP": ("pound", "pounds", "penny", "pence", 100),
    "PKR": ("rupee", "rupees", "paisa", "paisa", 100),
    "INR": ("rupee", "rupees", "paisa", "paisa", 100),
    "EGP": ("pound", "pounds", "piastre", "piastres", 100),
}

LETTERS = {c: c.upper() for c in "abcdefghijklmnopqrstuvwxyz"}
SYMBOLS = {"@": "at", ".": "dot", "-": "dash", "_": "underscore", "+": "plus", "/": "slash", "#": "hash"}


def _under_1000(n: int) -> str:
    parts = []
    h, r = divmod(n, 100)
    if h:
        parts.append(f"{ONES[h]} hundred")
    if r:
        if r < 20:
            parts.append(ONES[r])
        else:
            t, o = divmod(r, 10)
            parts.append(TENS[t] + (f"-{ONES[o]}" if o else ""))
    return " ".join(parts)


def cardinal(n: int) -> str:
    if n < 0:
        return "minus " + cardinal(-n)
    if n < 20:
        return ONES[n]
    parts = []
    for value, word in SCALES:
        if n >= value:
            q, n = divmod(n, value)
            parts.append(f"{cardinal(q)} {word}")
    if n:
        parts.append(_under_1000(n))
    return " ".join(parts)


def ordinal(n: int) -> str:
    words = cardinal(n)
    head, sep, last = words.rpartition("-") if "-" in words.split(" ")[-1] else words.rpartition(" ")
    if last in ORD_IRREG:
        last = ORD_IRREG[last]
    elif last.endswith("y"):
        last = last[:-1] + "ieth"
    else:
        last += "th"
    return f"{head}{sep}{last}" if sep else last


def year(n: int) -> str:
    if 2000 <= n <= 2009:
        return cardinal(n)
    if 1000 <= n <= 2099 and n % 100 != 0:
        hi, lo = divmod(n, 100)
        return f"{cardinal(hi)} {('oh ' + ONES[lo]) if lo < 10 else cardinal(lo)}"
    if 1000 <= n <= 2099 and n % 1000 != 0:
        return f"{cardinal(n // 100)} hundred"
    return cardinal(n)


def decimal(intpart: int, frac: str) -> str:
    return f"{cardinal(intpart)} point {' '.join(ONES[int(d)] for d in frac)}"


def digits(s: str) -> str:
    return " ".join(ONES[int(d)] for d in s if d.isdigit())


def money(major: int, minor: int, code: str) -> str:
    ms, mp, ns, np_, _ = CURRENCIES[code]
    out = f"{cardinal(major)} {ms if major == 1 else mp}"
    if minor:
        out += f" and {cardinal(minor)} {ns if minor == 1 else np_}"
    return out


def date(y: int | None, m: int, d: int) -> str:
    out = f"{MONTHS[m - 1]} {ordinal(d)}"
    if y is not None:
        out += f", {year(y)}"
    return out


def time_of_day(h: int, mi: int) -> str:
    suffix = "AM" if h < 12 else "PM"
    h12 = h % 12 or 12
    if mi == 0:
        return f"{cardinal(h12)} {suffix}" if h not in (0, 12) else ("midnight" if h == 0 else "noon")
    mins = f"oh {ONES[mi]}" if mi < 10 else cardinal(mi)
    return f"{cardinal(h12)} {mins} {suffix}"


def percent(spoken_number: str) -> str:
    return f"{spoken_number} percent"


def spell(token: str) -> str:
    """Spell an identifier: letters one by one, digits one by one, symbols by name."""
    out = []
    for ch in token:
        lo = ch.lower()
        if ch.isdigit():
            out.append(ONES[int(ch)])
        elif lo in LETTERS:
            out.append(LETTERS[lo])
        elif ch in SYMBOLS:
            out.append(SYMBOLS[ch])
    return " ".join(out)


COMMA = ", "

WORDS = {"at": "at", "dot": "dot", "plus": "plus", "and": "and", "minus": "minus"}
