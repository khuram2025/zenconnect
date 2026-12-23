"""What a waiting caller is told by the built-in phrases (ADR 0005 section 15, migration 155): place in line,
expected wait and a "please stay on the line" message, in Arabic and English.

Each phrase is one whole recorded sentence, so numbers sound natural and Arabic keeps its grammar. The recordings
ship with pbx-provisioner (services/pbx-provisioner/sounds/<lang>/queue/<name>.wav, made by sounds/build.py), which
copies them to sounds/<lang>/queue/ in the folder it shares with FreeSWITCH. Pure functions, no I/O.
"""
LANGUAGES = ("en", "ar")
POSITION_MAX = 20      # position-1 .. position-20, then position-many
WAIT_MINUTES = (*range(1, 11), *range(15, 61, 5))


def names():
    """Every phrase a language needs."""
    return ([f"position-{n}" for n in range(1, POSITION_MAX + 1)] + ["position-many", "wait-lt1"]
            + [f"wait-{m}" for m in WAIT_MINUTES] + ["wait-gt60", "hold"])


def position_phrase(pos):
    return f"position-{pos}" if pos <= POSITION_MAX else "position-many"


def wait_phrase(seconds):
    """Rounded up to the minute (to five minutes above ten), so that callers are rarely told too little."""
    if seconds < 60:
        return "wait-lt1"
    minutes = -(-int(seconds) // 60)
    for m in WAIT_MINUTES:
        if minutes <= m:
            return f"wait-{m}"
    return "wait-gt60"


def languages(wanted, both):
    """Languages to speak, in order: the first wanted one that has phrases (the caller's, then the queue's), and
    with both the other one after it."""
    out = [x for x in (str(w).split("-")[0].lower() for w in wanted or []) if x in LANGUAGES][:1] or ["en"]
    return out + [x for x in LANGUAGES if x not in out] if both else out


def phrases(announce, place, last_position=None):
    """Phrase names for one announcement. place = the ACD's queue.cmd.position reply. A caller whose place got
    worse (someone more urgent came in) is not told so: only the wait is given."""
    out = []
    pos, wait = place.get("position"), place.get("expected_wait_seconds")
    if announce.get("position") is True and isinstance(pos, int) and pos > 0 and not (last_position and pos > last_position):
        out.append(position_phrase(pos))
    if announce.get("wait") is True and isinstance(wait, (int, float)) and wait >= 0:
        out.append(wait_phrase(wait))
    if announce.get("hold_message") is True:
        out.append("hold")
    return out
