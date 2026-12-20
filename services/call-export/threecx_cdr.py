"""3CX-compatible CDR line (format 3cx_active_socket_v1): the 27 CDR fields 3CX can send over its Active Socket,
in 3CX's order, comma-separated, one call per line (CRLF by default). Input: the facts migration 055's
cdr_export_facts() gives for one call, and the company's export settings.

Field values follow what 3CX samples show (Ext.<n> for extensions, YYYY/MM/DD HH:MM:SS local times, HH:MM:SS talk
time, TerminatedBySrc / Failed, "Chain: a;b;"). Values that ZenConnect cannot know exactly are documented in
docs/csat-and-cdr-export.md section 4.3. Commas, line breaks and control characters inside a value become spaces, so
every line has exactly 27 fields.
"""
import re
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from zoneinfo import ZoneInfo

FIELDS = (
    "historyid", "callid", "duration", "time-start", "time-answered", "time-end", "reason-terminated",
    "from-no", "to-no", "from-dn", "to-dn", "dial-no", "reason-changed", "final-number", "final-dn",
    "bill-code", "bill-rate", "bill-cost", "bill-name", "chain", "from-type", "to-type", "final-type",
    "from-dispname", "to-dispname", "final-dispname", "missed-queue-calls",
)
assert len(FIELDS) == 27
# cdr_export_facts() kinds -> 3CX DN types
TYPES = {"extension": "Extension", "external": "Line", "queue": "Queue", "ivr": "IVR", "ring_group": "RingGroup",
         "voicemail": "VoiceMail", "conference": "Conference", "park": "Parking", "other": "Unknown"}
CLEAN_RE = re.compile(r"[,\r\n\x00-\x1f\x7f]+")
EXT_RE = re.compile(r"^[0-9]{3,6}$")
# caller hung up before anyone answered
SRC_CANCEL = {"ORIGINATOR_CANCEL", "NORMAL_CLEARING", "LOSE_RACE"}


def clean(v):
    if v is None:
        return ""
    return CLEAN_RE.sub(" ", str(v)).strip()


def ts(v, tz):
    if not v:
        return ""
    d = datetime.fromisoformat(str(v).replace("Z", "+00:00"))
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    return d.astimezone(tz).strftime("%Y/%m/%d %H:%M:%S")


def hms(seconds):
    s = max(0, int(seconds or 0))
    return f"{s // 3600:02d}:{s % 3600 // 60:02d}:{s % 60:02d}"


def money(v, places):
    if v is None or v == "":
        return ""
    try:
        return str(Decimal(str(v)).quantize(Decimal(1).scaleb(-places)))
    except (InvalidOperation, ValueError):
        return ""


def party(no, kind):
    """3CX writes internal parties as Ext.<n>."""
    no = clean(no)
    return f"Ext.{no}" if kind == "extension" and EXT_RE.match(no) else no


def fields(f, settings):
    """The 27 values (strings) of one call."""
    try:
        tz = ZoneInfo(settings.get("time_zone") or "UTC")
    except Exception:  # noqa: BLE001  unknown zone (checked by 055): UTC
        tz = timezone.utc
    answered = bool(f.get("answer"))
    from_kind, to_kind = f.get("from_kind") or "other", f.get("to_kind") or "other"
    from_no, to_no = party(f.get("from_no"), from_kind), party(f.get("to_no"), to_kind)
    trunk = clean(f.get("trunk_name"))
    from_dn = clean(f.get("from_no")) if from_kind != "external" else trunk
    to_dn = clean(f.get("to_no")) if to_kind != "external" else trunk
    final_ext = clean(f.get("final_ext"))
    if final_ext:
        final_no, final_dn, final_type, final_name = f"Ext.{final_ext}", final_ext, "Extension", clean(f.get("final_name"))
    elif answered:
        final_no, final_dn, final_type, final_name = to_no, to_dn, TYPES.get(to_kind, "Unknown"), clean(f.get("to_name"))
    else:
        final_no = final_dn = final_type = final_name = ""
    changed = "ReplacedDst" if final_ext and final_dn != to_dn else ""
    if answered:
        reason = "TerminatedBySrc"
    else:
        reason = "TerminatedBySrc" if (f.get("hangup_cause") or "") in SRC_CANCEL and not f.get("sip_code") else "Failed"
    chain = [x for x in (from_no, to_no) if x]
    # The queue may be the original destination or a later IVR selection.
    # Keep revisits in order and collapse only consecutive duplicates.
    for queue in f.get("queue_path") or []:
        number = clean(queue)
        if number and (not chain or chain[-1] != number):
            chain.append(number)
    if final_no and final_no not in chain:
        chain.append(final_no)
    missed = ";".join(f"Ext.{clean(x)}" for x in f.get("missed_queue_extensions") or [] if EXT_RE.match(clean(x)))
    vals = [
        f"{settings.get('historyid_prefix') or ''}{f.get('cdr_id')}",
        clean(f.get("call_id")),
        hms(f.get("billsec")) if answered else "",
        ts(f.get("start"), tz),
        ts(f.get("answer"), tz),
        ts(f.get("end"), tz),
        reason,
        from_no, to_no, from_dn, to_dn,
        clean(f.get("dial_no")),
        changed, final_no, final_dn,
        clean(f.get("billing_code")),
        money(f.get("bill_rate"), 4) if f.get("bill_rate") is not None else "",
        money(f.get("bill_cost"), 2),
        clean(f.get("bill_name")),
        "Chain: " + "".join(f"{x};" for x in chain) if chain else "",
        TYPES.get(from_kind, "Unknown"), TYPES.get(to_kind, "Unknown"), final_type,
        clean(f.get("from_name")), clean(f.get("to_name")), final_name,
        missed,
    ]
    out = [clean(v) for v in vals]
    assert len(out) == 27
    return out


def format_line(f, settings):
    end = "\n" if settings.get("line_ending") == "lf" else "\r\n"
    return ",".join(fields(f, settings)) + end
