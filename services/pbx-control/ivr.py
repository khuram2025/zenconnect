"""IVR runtime (pbx-control): runs a published zenconnect.ivr/v1 flow on a live call over the event socket.

pbx-provisioner writes each flow a DID points at to /zen/ivr/<flow_id>.json (ivr_published_flow(), shared
schedules inlined) and its recordings to /zen/ivr/prompts/<tid>/<lang>/<name>.wav. The DID's dial plan sets
zc_ivr_flow and parks the call in extension zc_ivr, which fires CUSTOM zc::ivr; pbx-control then runs the
flow node by node with sendmsg/execute and waits for each CHANNEL_EXECUTE_COMPLETE.

Events (stream ZC_IVR, CloudEvents): zc.<tid>.ivr.call.started | node | ended
  {call_id, flow_id, version, node_id, outcome?, did?, target?}
Post-call CSAT (054, csat.py): when the flow has a switched-on survey (csat_surveys), the keys pressed on its
questions are saved on the appliance's Postgres (csat_record), never in events or logs.
No secrets, no caller input (digits) in any event or log line.
"""
import asyncio
import hashlib
import http.client
import ipaddress
import json
import logging
import os
import re
import socket
import ssl
import urllib.parse
from datetime import date, datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import csat

log = logging.getLogger("pbx-control.ivr")
ENV = os.environ.get
FLOW_DIR = Path(ENV("ZEN_DIR", "/zen")) / "ivr"
FS_FLOW_DIR = ENV("FS_IVR_DIR", "/etc/freeswitch/zen/ivr")   # the same files as FreeSWITCH sees them
TTS_DIR = ENV("FS_TTS_DIR", "/var/lib/freeswitch/tts")       # FreeSWITCH's own volume (say cache)
MAX_STEPS = 500
DIRECT_RE = re.compile(r"^[0-9]{3,6}$")
VAR_RE = re.compile(r"\{\{\s*([A-Za-z_][A-Za-z0-9_.]{0,63})\s*\}\}")
NODE_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
TOKEN_RE = re.compile(r"^[A-Za-z0-9_.:@-]{1,64}$")  # AI agent id, as pbx_control.TOKEN_RE
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
DAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
SILENCE = "silence_stream://20"
TTS_WAIT = 15  # seconds a collecting prompt waits for its text to be rendered
HTTP_MAX_BYTES = 65536
# TTS engines FreeSWITCH can use, per language prefix (only engines whose module is loaded are used)
TTS_ENGINES = {"en": ("flite", "mod_flite", "slt")}
TTS_VOICES = {"flite": ("kal", "slt", "rms", "awb")}
REFUSE_QUEUE = {"unknown_queue", "queue_disabled", "queue_full"}
QUEUE_NUMBER_RE = re.compile(r"^80[0-9]{2}$")
LANG_RE = re.compile(r"^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$")
MODES = ("open", "closed", "holiday")

_flows = {}  # flow_id -> (mtime_ns, doc)


def load_flow(flow_id):
    """The published flow document written by pbx-provisioner, or None (unpublished / unknown)."""
    if not UUID_RE.match(flow_id or ""):
        return None
    p = FLOW_DIR / f"{flow_id}.json"
    try:
        m = p.stat().st_mtime_ns
        hit = _flows.get(flow_id)
        if hit and hit[0] == m:
            return hit[1]
        doc = json.loads(p.read_text())
    except (OSError, ValueError):
        return None
    _flows[flow_id] = (m, doc)
    return doc


# ----------------------------------------------------------------------------- schedules
def _hm(s):
    h, _, m = str(s).partition(":")
    return int(h) * 60 + int(m or 0)


def _in_windows(windows, minutes):
    for w in windows or []:
        try:
            if _hm(w["open"]) <= minutes < _hm(w["close"]):
                return True
        except (KeyError, ValueError, TypeError):
            continue
    return False


def _day(s):
    return date.fromisoformat(str(s)[:10])


def _covers(h, today):
    start = _day(h["date"])
    end = _day(h.get("end_date") or h["date"])
    if h.get("recurring") == "yearly":
        md, s, e = (today.month, today.day), (start.month, start.day), (end.month, end.day)
        return s <= md <= e if s <= e else (md >= s or md <= e)  # a range may cross the new year
    return start <= today <= end


def _ts(s):
    return datetime.fromisoformat(str(s).replace("Z", "+00:00"))


def override_active(ov, now):
    """An override {mode, from?, until?} is on when now is in [from, until); a bad time switches it off."""
    if not isinstance(ov, dict) or ov.get("mode") not in MODES:
        return False
    try:
        if ov.get("from") and now < _ts(ov["from"]):
            return False
        return not ov.get("until") or now < _ts(ov["until"])
    except (ValueError, TypeError):
        return False


def parse_number_override(v):
    """zc_ivr_override channel variable "<mode>|<from>|<until>" (render.ivr_override_value) -> dict or None."""
    mode, _, rest = str(v or "").partition("|")
    if mode not in MODES:
        return None
    frm, _, until = rest.partition("|")
    return {"mode": mode, **({"from": frm} if frm else {}), **({"until": until} if until else {})}


def schedule_state(sch, now=None):
    """open | closed | holiday, in the schedule's time zone; first match wins (flow-format.md)."""
    now = now or datetime.now(timezone.utc)
    try:
        tz = ZoneInfo(sch.get("timezone") or "UTC")
    except Exception:  # noqa: BLE001
        log.warning("unknown time zone %r, using UTC", sch.get("timezone"))
        tz = timezone.utc
    local = now.astimezone(tz)
    today, minutes = local.date(), local.hour * 60 + local.minute
    ov = sch.get("override")
    if override_active(ov, now):
        return ov["mode"]
    for h in sch.get("holidays") or []:
        try:
            if _covers(h, today):
                return "open" if _in_windows(h.get("hours"), minutes) else "holiday"
        except (KeyError, ValueError, TypeError):
            continue
    if today.isoformat() in {str(d)[:10] for d in sch.get("closed_dates") or []}:
        return "holiday"
    day = DAYS[local.weekday()]
    if _in_windows([w for w in sch.get("weekly") or [] if day in (w.get("days") or [])], minutes):
        return "open"
    return "closed"


# ----------------------------------------------------------------------------- http_tool
def _blocked_ip(ip, own):
    ip = ipaddress.ip_address(ip.split("%")[0])
    if ip.version == 6 and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return (not ip.is_global) or ip.is_multicast or str(ip) in own


class _PinnedHTTP(http.client.HTTPConnection):
    def __init__(self, host, port, ip, timeout):
        super().__init__(host, port, timeout=timeout)
        self._ip = ip

    def connect(self):
        self.sock = socket.create_connection((self._ip, self.port), self.timeout)


class _PinnedHTTPS(http.client.HTTPSConnection):
    def __init__(self, host, port, ip, timeout):
        super().__init__(host, port, timeout=timeout, context=ssl.create_default_context())
        self._ip = ip

    def connect(self):
        sock = socket.create_connection((self._ip, self.port), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


def http_call(method, url, headers, body, timeout_s, own_ips):
    """One request to a public address only: the host is resolved once, every address must be global
    (no loopback, private, link-local, CGNAT, reserved, or this appliance), and the connection goes to
    the address that was checked (no second lookup, no redirects). Returns (status, body text)."""
    p = urllib.parse.urlsplit(url)
    if p.scheme not in ("http", "https") or not p.hostname or p.username or p.password:
        raise ValueError("url must be http(s)://host/... without credentials")
    port = p.port or (443 if p.scheme == "https" else 80)
    addrs = {a[4][0] for a in socket.getaddrinfo(p.hostname, port, type=socket.SOCK_STREAM)}
    if not addrs or any(_blocked_ip(a, own_ips) for a in addrs):
        raise PermissionError("target address is not public")
    ip = sorted(addrs)[0]
    cls = _PinnedHTTPS if p.scheme == "https" else _PinnedHTTP
    conn = cls(p.hostname, port, ip, timeout_s)
    try:
        path = (p.path or "/") + (f"?{p.query}" if p.query else "")
        conn.request(method, path, body=body, headers=headers)
        r = conn.getresponse()
        return r.status, r.read(HTTP_MAX_BYTES).decode("utf-8", "replace")
    finally:
        conn.close()


# ----------------------------------------------------------------------------- one call
class Hangup(Exception):
    pass


class Session:
    """One flow running on one call. ctl is the pbx-control Control (ESL, NATS, transfers)."""

    def __init__(self, ctl, rt, call_id, tid, dom, doc, start_node, e):
        self.ctl, self.rt = ctl, rt
        self.u, self.tid, self.dom, self.doc = call_id, tid, dom, doc
        self.defn = doc.get("definition") or {}
        self.flow_id, self.version = doc.get("flow_id"), doc.get("version")
        self.nodes = {n.get("id"): n for n in self.defn.get("nodes") or [] if isinstance(n, dict)}
        self.start = start_node or self.defn.get("start")
        self.did = e.get("variable_zc_did")
        self.number = e.get("variable_zc_ivr_number") if re.match(r"^[0-9]{4}$", e.get("variable_zc_ivr_number") or "") else None
        # per-IVR-number override (044): beats every schedule of the flow while it is on
        self.number_override = parse_number_override(e.get("variable_zc_ivr_override"))
        self.vars = {
            "caller_number": e.get("Caller-Caller-ID-Number"),
            "called_number": self.did or e.get("Caller-Destination-Number"),
            "language": e.get("variable_zc_ivr_language") or self.defn.get("default_language") or "en",
            "call_id": call_id, "tenant_id": tid,
        }
        self.caller_name = (e.get("Caller-Caller-ID-Name") or "")[:80] or None
        self.answered = e.get("Answer-State") == "answered"
        self.bridging = self.bridged = False
        self.outcome, self.target, self.node_id = None, None, None
        em = self.defn.get("emergency") or {}
        self.emergency = {str(n) for n in em.get("numbers") or [] if re.match(r"^[0-9]{2,6}$", str(n))}
        self.emergency_dest = str(em.get("destination") or "")
        self.e = e              # the CUSTOM zc::ivr event (channel variables), for the CSAT survey (054)
        self.survey = None      # csat.Run when this flow is a switched-on survey

    # --- helpers
    def get(self, name):
        v = self.vars
        for part in str(name).split("."):
            if not isinstance(v, dict) or part not in v:
                return None
            v = v[part]
        return v

    def tpl(self, text):
        def sub(m):
            v = self.get(m.group(1))
            return "" if v is None else (v if isinstance(v, str) else json.dumps(v))
        return VAR_RE.sub(sub, str(text))

    async def event(self, kind, **extra):
        data = {"call_id": self.u, "flow_id": self.flow_id, "version": self.version, "node_id": self.node_id}
        if self.did:
            data["did"] = self.did
        if self.number:
            data["number"] = self.number
        data.update(extra)
        await self.rt.publish(self.tid, kind, data, self.u)

    async def app(self, name, arg=""):
        e = await self.ctl.execute(self.u, name, arg)
        if e is None or e.get("Channel-State") in ("CS_HANGUP", "CS_REPORTING", "CS_DESTROY") \
                or e.get("Answer-State") == "hangup":
            raise Hangup()
        return e

    async def set_vars(self, values):
        """A menu option's `set`. A new language is also kept on the channel (zc_ivr_language), so the
        caller's choice survives a transfer to another IVR number and a return from a queue (on_timeout)."""
        for k, v in (values or {}).items():
            if re.match(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$", str(k)):
                self.vars[k] = v
                if k == "language" and LANG_RE.match(str(v)):
                    await self.ctl.esl.api(f"uuid_setvar {self.u} zc_ivr_language {v}")

    async def ensure_answered(self):
        if not self.answered:
            await self.app("answer")
            self.answered = True

    async def prompt_files(self, prompt, wait=0):
        """FreeSWITCH file list for a prompt in the call's language (default language as a fallback).
        wait: seconds to wait for text that is still being rendered (prompts that collect keys: spoken
        live, the keys pressed during it would be lost)."""
        if not isinstance(prompt, dict):
            return []
        lang = self.vars.get("language") or "en"
        default = self.defn.get("default_language") or lang
        audio, say = prompt.get("audio"), prompt.get("say")
        if isinstance(audio, dict):
            for lg in (lang, default):
                name = audio.get(lg)
                if isinstance(name, str) and re.match(r"^[a-z0-9][a-z0-9_-]{0,63}$", name):
                    if (FLOW_DIR / "prompts" / self.tid / lg / f"{name}.wav").exists():
                        return [f"{FS_FLOW_DIR}/prompts/{self.tid}/{lg}/{name}.wav"]
                    log.warning("flow %s: recording %s/%s missing", self.flow_id, lg, name)
        if isinstance(say, dict):
            for lg in (lang, default):
                if isinstance(say.get(lg), str):
                    f = await self.rt.tts(self.defn, lg, self.tpl(say[lg]), self.flow_id, wait)
                    return [f] if f else []
        return []

    async def play_file(self, f):
        """A cached or recorded file by playback; text not rendered yet ("say:engine:voice:text") is
        spoken live by the speak application."""
        if f.startswith("say:"):
            engine, voice, text = f[4:].split(":", 2)
            await self.app("speak", f"{engine}|{voice}|{text}")
        else:
            await self.app("playback", f)

    async def play(self, prompt):
        files = await self.prompt_files(prompt)
        for f in files:
            await self.play_file(f)

    async def read_digits(self, files, timeout_ms, terminators=""):
        """One digit (prompt first, if any): the DTMF already queued on the channel counts."""
        if any(x.startswith("say:") for x in files):
            # text not rendered yet: spoken first (read takes no spaces in its file argument);
            # keys pressed meanwhile stay queued for the read
            for x in files:
                await self.play_file(x)
            files = []
        f = files[0] if len(files) == 1 else ("file_string://" + "!".join(files) if files else SILENCE)
        e = await self.app("read", f"1 1 {f} zc_ivr_digit {int(timeout_ms)} {terminators or '#'}")
        d = e.get("variable_zc_ivr_digit") or ""
        return d if re.match(r"^[0-9*#]$", d) else ""

    async def read_more(self, upto, inter_ms, term):
        """Up to `upto` further keys in one application, each within inter_ms of the last (keys pressed
        between two applications would be lost: the parked channel drops them)."""
        t = term if term in ("#", "*") else "none"
        e = await self.app("play_and_get_digits",
                           f"1 {int(upto)} 1 {int(inter_ms)} {t} {SILENCE} {SILENCE} zc_ivr_more [0-9*#]+ {int(inter_ms)}")
        d = e.get("variable_zc_ivr_more") or ""
        return d if re.match(r"^[0-9*#]+$", d) else ""

    # --- run
    async def run(self):
        outcome = "error"
        try:
            self.node_id = self.start
            await self.event("started")
            await self.survey_begin()
            node = self.start
            for _ in range(MAX_STEPS):
                n = self.nodes.get(node)
                if n is None:
                    log.error("flow %s: no node %r", self.flow_id, node)
                    break
                self.node_id = node
                await self.event("node")
                nxt = await self.step(n)
                if nxt is None:
                    break
                node = nxt
            else:
                log.error("flow %s: too many steps, hanging up", self.flow_id)
            outcome = self.outcome or "error"
            if outcome == "error":
                await self.app("hangup", "NORMAL_TEMPORARY_FAILURE")
        except (Hangup, asyncio.CancelledError):
            outcome = self.outcome or ("routed" if self.bridged else "caller_hangup")
        except Exception as ex:  # noqa: BLE001
            log.error("flow %s on %s failed: %s", self.flow_id, self.u, ex)
            outcome = "error"
            try:
                await self.ctl.esl.api(f"uuid_kill {self.u} NORMAL_TEMPORARY_FAILURE")
            except Exception:  # noqa: BLE001
                pass
        finally:
            try:
                extra = {"outcome": outcome}
                if self.target:
                    extra["target"] = self.target
                await asyncio.shield(self.event("ended", **extra))
            except Exception as ex:  # noqa: BLE001
                log.error("ivr.call.ended failed: %s", ex)
            if self.survey:  # after ivr.call.ended: a CSAT failure never hides that event
                try:
                    await asyncio.shield(self.survey.finish(outcome))
                except Exception as ex:  # noqa: BLE001
                    log.error("csat finish failed: %s", type(ex).__name__)
        log.info("flow %s v%s on %s ended at %s: %s", self.flow_id, self.version, self.u, self.node_id, outcome)

    async def survey_begin(self):
        try:
            call = getattr(self.ctl, "calls", {}).get(self.u)
            self.survey = await self.rt.csat.begin(self, self.e, call, lambda x: self.ctl.is_user(self.dom, x))
        except Exception as ex:  # noqa: BLE001
            log.error("flow %s: csat survey not started: %s", self.flow_id, type(ex).__name__)
            self.survey = None

    def survey_answer(self, n, digits):
        if self.survey:
            try:
                self.survey.answer(n, digits)
            except Exception as ex:  # noqa: BLE001
                log.error("csat answer not kept: %s", type(ex).__name__)

    async def step(self, n):
        t = n.get("type")
        if t == "answer":
            await self.ensure_answered()
            return n.get("next")
        if t == "play":
            await self.ensure_answered()
            await self.play(n.get("prompt"))
            return n.get("next")
        if t == "collect_dtmf":
            await self.ensure_answered()
            return await self.collect(n)
        if t == "condition":
            for b in n.get("branches") or []:
                if self.cond(b.get("when") or {}):
                    return b.get("next")
            return n.get("else")
        if t == "route":
            return await self.route(n)
        if t == "transfer":
            return await self.transfer(n)
        if t == "hangup":
            self.outcome = "hangup"
            await self.app("hangup", "NORMAL_CLEARING")
            return None
        if t == "http_tool":
            return await self.http(n)
        if t == "ai_agent":
            return await self.ai_agent(n)
        log.error("flow %s: unknown node type %r", self.flow_id, t)
        return None

    def cond(self, w):
        if not isinstance(w, dict):
            return False
        if "all" in w:
            return all(self.cond(x) for x in w["all"] or [])
        if "any" in w:
            return any(self.cond(x) for x in w["any"] or [])
        if "not" in w:
            return not self.cond(w["not"])
        if "schedule" in w:
            sch = (self.defn.get("schedules") or {}).get(w["schedule"])
            if self.number_override and override_active(self.number_override, datetime.now(timezone.utc)):
                st = self.number_override["mode"]
            else:
                st = schedule_state(sch) if isinstance(sch, dict) else "closed"
            want = w.get("is")
            return st == "open" if want == "open" else st == "holiday" if want == "holiday" else st in ("closed", "holiday")
        if "var" in w:
            v, op, val = self.get(w["var"]), w.get("op", "eq"), w.get("value")
            try:
                if op == "exists":
                    return v is not None
                if op == "not_exists":
                    return v is None
                if op == "eq":
                    return str(v) == str(val) if v is not None else val is None
                if op == "neq":
                    return str(v) != str(val)
                if op == "in":
                    return str(v) in {str(x) for x in val or []}
                if op == "gt":
                    return float(v) > float(val)
                if op == "lt":
                    return float(v) < float(val)
                if op == "matches":
                    return v is not None and re.search(str(val), str(v)) is not None
            except (TypeError, ValueError, re.error):
                return False
        return False

    async def emergency_now(self):
        self.outcome, self.target = "emergency", self.emergency_dest
        log.warning("flow %s: emergency number dialled on %s, to %s", self.flow_id, self.u, self.emergency_dest)
        await self.ctl.esl.api(f"uuid_transfer {self.u} {self.emergency_dest} XML {self.dom}")

    async def collect(self, n):
        """A menu or an input. A failed attempt is "no_input" (no key before timeout_ms) or "invalid" (keys
        that are not an option / do not fit the input rules). The next attempt starts with that kind's
        prompt (no_input_prompt / invalid_prompt, else retry_prompt), then the main prompt. Attempts end
        after max_attempts in all, or max_no_input / max_invalid of one kind; the call then goes to
        on_no_input / on_invalid for the kind of the last failure, else on_failure."""
        menu = n.get("mode", "menu") == "menu"
        options = {str(k): v for k, v in (n.get("options") or {}).items()} if menu else {}
        dd = n.get("direct_dial") if menu and isinstance(n.get("direct_dial"), dict) else None
        min_d = max(1, int(n.get("min_digits") or 1))
        max_d = max(min_d, int(n.get("max_digits") or 1))
        timeout = int(n.get("timeout_ms") or 5000)
        inter = int(n.get("inter_digit_timeout_ms") or 2000)
        term = str(n.get("terminator") or "#")[:1]
        tries = max(1, int(n.get("max_attempts") or 3))
        limit = {"no_input": max(1, int(n.get("max_no_input") or tries)),
                 "invalid": max(1, int(n.get("max_invalid") or tries))}
        count = {"no_input": 0, "invalid": 0}
        last = None
        for attempt in range(tries):
            files = []
            if attempt:
                lead = n.get(f"{last}_prompt") or n.get("retry_prompt")
                files = await self.prompt_files(lead, wait=TTS_WAIT)
            files += await self.prompt_files(n.get("prompt"), wait=TTS_WAIT)
            digits = await self.read_digits(files, timeout, term)
            pressed = bool(digits)
            if digits and digits != term:
                # how many more keys can still matter: an emergency number this is the start of, a
                # longer menu option, direct dial, or input up to max_digits
                em_more = max([len(x) - len(digits) for x in self.emergency if x.startswith(digits) and x != digits] or [0])
                want = 0
                if not menu or dd is not None:
                    want = max_d - len(digits)
                elif any(k.startswith(digits) and k != digits for k in options):
                    want = max(len(k) for k in options if k.startswith(digits)) - len(digits)
                if em_more:
                    # an emergency number goes through as soon as it is complete, never waits for more
                    digits += await self.read_more(em_more, inter, term)
                    want -= len(digits) - 1
                    if digits in self.emergency or len(digits) - 1 < em_more:
                        want = 0
                if want > 0:
                    digits += await self.read_more(want, inter, term)
            log.debug("flow %s: %s collected %d keys", self.flow_id, n.get("id"), len(digits))
            if digits.endswith(term):
                digits = digits[:-1]
            if digits in self.emergency:
                await self.emergency_now()
                return None
            if digits and menu:
                opt = options.get(digits)
                if isinstance(opt, dict):
                    self.survey_answer(n, digits)
                    await self.set_vars(opt.get("set"))
                    return opt.get("next")
                if dd is not None and DIRECT_RE.match(digits):
                    if await self.ring(digits, int(dd.get("timeout_s") or 20)):
                        return None
                    return dd.get("on_failure") or n.get("on_failure")
            elif digits and len(digits) >= min_d and (not n.get("pattern") or re.fullmatch(str(n["pattern"]), digits)):
                if n.get("save_as") and re.match(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$", str(n["save_as"])):
                    self.vars[n["save_as"]] = digits
                self.survey_answer(n, digits)
                return n.get("next")
            # a key that is only the terminator counts as invalid: the caller did press something
            last = "invalid" if pressed else "no_input"
            count[last] += 1
            if count[last] >= limit[last]:
                break
        # on_timeout: the console's older name for on_no_input
        dest = ((n.get("on_no_input") or n.get("on_timeout")) if last == "no_input" else n.get("on_invalid") if last == "invalid" else None)
        log.info("flow %s: %s attempts used up (last: %s)", self.flow_id, n.get("id"), last or "-")
        if self.survey:
            self.survey.used_up(n, last)
        return dest or n.get("on_failure")

    async def ring(self, ext, timeout_s):
        """Ring a tenant extension from inside the flow. True when it answered (the flow is over), False
        on no answer / busy / unknown (the flow goes on)."""
        timeout_s = max(5, min(timeout_s, 120))
        if not self.ctl.is_user(self.dom, ext):
            if self.ctl.is_number(self.dom, ext):  # ring group or other dial-plan number: hand it over
                self.outcome, self.target = "routed", f"extension:{ext}"
                await self.ctl.esl.api(f"uuid_transfer {self.u} {ext} XML {self.dom}")
                return True
            return False
        self.bridging, self.target = True, f"extension:{ext}"
        e = await self.app("bridge", f"{{leg_timeout={timeout_s},ignore_early_media=true}}user/{ext}@{self.dom}")
        self.bridging = False
        if self.bridged or e.get("variable_originate_disposition") == "SUCCESS":
            self.outcome = "routed"
            await self.app("hangup", "NORMAL_CLEARING")
            return True
        self.target = None
        return False

    async def route(self, n):
        tg = n.get("target") or {}
        kind = tg.get("kind")
        fail = n.get("on_failure")
        if kind == "queue" and tg.get("queue"):
            await self.ensure_answered()
            q = str(tg["queue"])[:64]
            lang = self.vars.get("language")
            # a queue by its ACD name, or by its number (8000-8099) as on 3CX
            req = {"call_id": self.u, ("queue_number" if QUEUE_NUMBER_RE.match(q) else "queue_name"): q,
                   "caller_number": self.vars.get("caller_number"), "language": lang,
                   "max_wait_seconds": int(n.get("timeout_s") or 300)}
            if self.caller_name:
                req["caller_name"] = self.caller_name
            if n.get("priority") is not None:
                req["priority"] = int(n["priority"])
            if n.get("required_skills"):
                req["required_skills"] = [str(s)[:64] for s in n["required_skills"]][:16]
            if n.get("intent"):
                req["intent"] = str(n["intent"])[:64]
            # after timeout_s in the queue: timeout_target (an extension or a mailbox, e.g. the 3CX "destination
            # if no answer"), else (unless use_queue_overflow) back into this flow at on_failure, else the
            # queue's own overflow
            tt = n.get("timeout_target") if isinstance(n.get("timeout_target"), dict) else {}
            tt_ext = str(tt.get("extension") or "")
            queue_decides = n.get("use_queue_overflow") is True
            if tt.get("kind") in ("extension", "voicemail") and DIRECT_RE.match(tt_ext):
                req["on_timeout"] = {"type": tt["kind"], "value": tt_ext}
            elif fail and NODE_RE.match(str(fail)) and not queue_decides:
                req["on_timeout"] = {"type": "ivr", "value": f"{self.flow_id}:{fail}"}
            rep = await self.ctl.request_enqueue(self.tid, self.u, req)
            if rep and rep.get("ok"):
                self.outcome, self.target = "routed", f"queue:{q}"
                await self.ctl.set_queue_vars(self.u, rep)
                await self.ctl.esl.api(f"uuid_transfer {self.u} zc_ivr_queued XML {self.dom}")
                media = getattr(self.ctl, "queue_media", None)  # queue intro/comfort prompts (ACD parity work)
                if media:
                    await media(self.tid, self.u, rep)
                return None
            code = (rep or {}).get("code", "no_reply")
            fb = (rep or {}).get("fallback")
            # the queue's own overflow: for "nobody logged in", when the node lets the queue decide, or when the
            # node has nowhere else to go (a full or switched-off queue would otherwise end the call)
            if fb and (code not in REFUSE_QUEUE or queue_decides or not fail):
                self.outcome, self.target = "routed", f"{fb.get('type')}:{fb.get('value')}"
                await self.ctl.transfer(self.tid, self.u, fb)
                return None
            log.info("flow %s: queue %s refused (%s), on_failure", self.flow_id, q, code)
            return fail
        ext = str(tg.get("extension") or "")
        if kind == "extension" and DIRECT_RE.match(ext):
            if await self.ring(ext, int(n.get("timeout_s") or 30)):
                return None
            return fail
        if kind == "voicemail" and DIRECT_RE.match(ext):
            self.outcome, self.target = "routed", f"voicemail:{ext}"
            await self.ctl.esl.api(f"uuid_transfer {self.u} *99{ext} XML {self.dom}")
            return None
        log.error("flow %s: bad route target", self.flow_id)
        return fail

    async def ai_agent(self, n):
        """Hand the call to an AI voice agent (ADR 0011). The voice runtime owns the call from here; if it cannot
        take it, the flow continues at on_error. The node's outcomes are not followed yet: when the session ends,
        pbx-control uses the runtime's fallback (a queue or voicemail), as for any ai_agent target."""
        agent = str(n.get("agent") or "")
        if not TOKEN_RE.match(agent):
            log.error("flow %s: ai_agent node %s has a bad agent id", self.flow_id, n.get("id"))
            return n.get("on_error")
        await self.ensure_answered()
        target = {"type": "ai_agent", "value": agent, "flow_id": self.flow_id,
                  "node": {"id": str(n.get("id") or ""), "max_turns": int(n.get("max_turns") or 20),
                           "timeout_s": int(n.get("timeout_s") or 600)}}
        lang = n.get("language") or self.vars.get("language")
        if lang:
            target["language"] = str(lang)[:8]
        inputs = {k: self.vars[k] for k in (n.get("inputs") or []) if self.vars.get(k) is not None}
        if inputs:
            target["inputs"] = inputs
        err = n.get("on_error")
        if err and NODE_RE.match(str(err)):
            # the session could not start or broke without an end frame: come back to this flow
            target["fallback"] = {"type": "ivr", "value": f"{self.flow_id}:{err}"}
        rep = await self.ctl.ai_agent(self.tid, self.u, target)
        if rep.get("ok"):
            self.outcome, self.target = "routed", f"ai_agent:{agent}"
            return None
        if rep.get("fallback"):  # pbx-control already moved the call (the agent's handover queue or on_error)
            self.outcome, self.target = "routed", rep.get("fallback_target") or f"ivr:{err}"
            return None
        log.info("flow %s: ai_agent %s not available (%s), on_error", self.flow_id, agent, rep.get("message"))
        return err

    async def transfer(self, n):
        to = str(n.get("to") or "")
        if re.match(r"^\+[1-9][0-9]{6,14}$", to) or DIRECT_RE.match(to):
            self.outcome, self.target = "transferred", to
            await self.ctl.esl.api(f"uuid_transfer {self.u} {to} XML {self.dom}")
            return None
        log.info("flow %s: transfer target not supported (only E.164 or an extension), on_failure", self.flow_id)
        return n.get("on_failure")

    async def http(self, n):
        method = str(n.get("method") or "GET").upper()
        if method not in ("GET", "POST", "PUT", "PATCH", "DELETE"):
            return n.get("on_error")
        url = self.tpl(n.get("url") or "")
        headers = {}
        for k, v in (n.get("headers") or {}).items():
            v = self.tpl(v)
            if re.match(r"^[A-Za-z0-9-]{1,64}$", str(k)) and "\r" not in v and "\n" not in v:
                headers[str(k)] = v
        body = n.get("body")
        if body is not None:
            body = self.tpl(json.dumps(body) if not isinstance(body, str) else body).encode()
            headers.setdefault("Content-Type", "application/json")
        timeout = max(0.5, min(float(n.get("timeout_ms") or 3000) / 1000, 10))
        loop = asyncio.get_running_loop()
        try:
            status, text = await asyncio.wait_for(loop.run_in_executor(
                None, http_call, method, url, headers, body, timeout, self.ctl.own_ips()), timeout + 2)
        except PermissionError:
            log.warning("flow %s: http_tool %s refused: target is not a public address", self.flow_id, n.get("id"))
            return n.get("on_error")
        except Exception as ex:  # noqa: BLE001
            log.info("flow %s: http_tool %s failed: %s", self.flow_id, n.get("id"), type(ex).__name__)
            return n.get("on_error")
        if not 200 <= status < 300:
            return n.get("on_error")
        if n.get("save_as") and re.match(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$", str(n["save_as"])):
            try:
                self.vars[n["save_as"]] = json.loads(text)
            except ValueError:
                self.vars[n["save_as"]] = text
        return n.get("next")


class Runtime:
    def __init__(self, ctl):
        self.ctl = ctl
        self.runs = {}        # call_id -> (task, Session)
        self.tts_ok = {}      # engine module -> loaded?
        self.tts_logged = set()
        self.tts_jobs = {}      # cache file -> render task (one at a time per text)
        self.prerendered = set()  # (flow_id, version) whose say texts were rendered by this process
        self.csat = csat.Csat()   # post-call surveys (054); records nothing unless a survey is switched on

    async def publish(self, tid, kind, data, correlation):
        await self.ctl.publish_event(tid, f"ivr.call.{kind}", data, correlation, "ZC_IVR")

    async def tts(self, defn, lang, text, flow_id, wait=0):
        """The cached WAV of `text` (key = hash(text, lang, engine, voice)), or a file string FreeSWITCH
        speaks live while the cache is being rendered; None when no engine is available for the language
        (Arabic until one is approved: logged once per flow and language, the prompt is skipped)."""
        eng = TTS_ENGINES.get(lang.split("-")[0])
        if eng and eng[1] not in self.tts_ok:
            out = await self.ctl.esl.api(f"module_exists {eng[1]}")
            self.tts_ok[eng[1]] = out.strip() == "true"
        if not eng or not self.tts_ok.get(eng[1]):
            if (flow_id, lang) not in self.tts_logged:
                self.tts_logged.add((flow_id, lang))
                log.warning("flow %s: no text-to-speech engine for %r yet; `say` prompts are skipped", flow_id, lang)
            return None
        engine, _, voice = eng
        want = (defn.get("voice") or {}).get(lang)
        if isinstance(want, str) and want.strip().lower() in TTS_VOICES.get(engine, ()):
            voice = want.strip().lower()  # a voice the engine has; anything else keeps the default
        text = re.sub(r"[\r\n|!]", " ", text)[:1000]
        key = hashlib.sha256(json.dumps([text, lang, engine, voice]).encode()).hexdigest()[:32]
        path = f"{TTS_DIR}/{key}.wav"
        if (await self.ctl.esl.api(f"file_exists {path}")).strip() == "true":
            return path  # checked on every use: the cache directory may be cleared at any time
        # first use: render it once in the background (a null channel records what flite says), and
        # let FreeSWITCH speak it live for this caller
        if path not in self.tts_jobs:
            self.tts_jobs[path] = asyncio.ensure_future(self._render(engine, voice, text, path))
        if wait:
            try:
                if await asyncio.wait_for(asyncio.shield(self.tts_jobs[path]), wait):
                    return path
            except asyncio.TimeoutError:
                pass
        return "say:{}:{}:{}".format(engine, voice, text.replace(":", " "))

    def prerender(self, doc):
        """Render a flow's fixed `say` texts (no {{variables}}) once per version and process, so callers
        hear cached prompts from the first call on."""
        key = (doc.get("flow_id"), doc.get("version"))
        if key in self.prerendered:
            return
        self.prerendered.add(key)
        defn = doc.get("definition") or {}
        texts = set()

        def walk(x):
            if isinstance(x, dict):
                say = x.get("say")
                if isinstance(say, dict):
                    texts.update((lg, t) for lg, t in say.items()
                                 if isinstance(lg, str) and isinstance(t, str) and t.strip() and not VAR_RE.search(t))
                for v in x.values():
                    walk(v)
            elif isinstance(x, list):
                for v in x:
                    walk(v)
        walk(defn.get("nodes"))

        async def go():
            for lg, t in sorted(texts):
                try:
                    await self.tts(defn, lg, t, key[0])
                except Exception as ex:  # noqa: BLE001
                    log.warning("flow %s: say prerender failed: %s", key[0], ex)
        asyncio.ensure_future(go())

    async def _render(self, engine, voice, text, path):
        try:
            if await self.ctl.render_tts(engine, voice, text, path):
                log.info("rendered say text into %s", path.rsplit("/", 1)[-1])
                return True
        except Exception as ex:  # noqa: BLE001
            log.error("say render failed: %s", ex)
        finally:
            self.tts_jobs.pop(path, None)

    def start(self, e):
        """CUSTOM zc::ivr: the call is parked in zc_ivr; run its flow (zc_ivr_flow[, zc_ivr_node])."""
        u, tid = e.get("Unique-ID"), e.get("variable_zc_tenant_id")
        flow_id, node = e.get("variable_zc_ivr_flow") or "", e.get("variable_zc_ivr_node") or ""
        old = self.runs.pop(u, None)
        if old:
            old[0].cancel()
        doc = load_flow(flow_id)
        dom = self.ctl.domain(tid) if tid else None
        if not doc or not dom or doc.get("tenant_id") != tid:
            log.warning("call %s: flow %s is not published for this tenant; not available", u, flow_id or "-")
            asyncio.ensure_future(self.ctl.esl.api(f"uuid_transfer {u} zc_ivr_unavailable XML {dom}" if dom
                                                   else f"uuid_kill {u} NORMAL_TEMPORARY_FAILURE"))
            return
        if node and node not in {n.get("id") for n in (doc.get("definition") or {}).get("nodes") or []}:
            log.warning("call %s: flow %s has no node %s, starting at the top", u, flow_id, node)
            node = ""
        self.prerender(doc)
        if self.csat.on:
            self.csat.ensure_loop()  # writes survey runs kept during a database outage
        s = Session(self.ctl, self, u, tid, dom, doc, node or None, e)
        task = asyncio.ensure_future(s.run())
        self.runs[u] = (task, s)
        task.add_done_callback(lambda _t, u=u, task=task: self.runs.pop(u, None) if self.runs.get(u, (None,))[0] is task else None)
        log.info("call %s: running flow %s v%s from %s", u, flow_id, doc.get("version"), s.start)

    def hangup(self, u):
        r = self.runs.get(u)
        if r:
            r[0].cancel()

    def bridged(self, u):
        r = self.runs.get(u)
        if r and r[1].bridging:
            r[1].bridged = True
