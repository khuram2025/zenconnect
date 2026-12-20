"""Post-call CSAT surveys (migration 054, docs/csat-and-cdr-export.md): the IVR runtime (ivr.py) records the
keys a caller presses in a survey flow, on the appliance's own Postgres, only for flows whose survey a company
switched on (csat_surveys.enabled; off by default).

- csat_survey_for(tenant, flow) gives the survey settings (or NULL: nothing is recorded). Settings are cached
  for CONFIG_TTL seconds; when the database cannot be reached the last known settings are used.
- csat_record(tenant, flow, call, doc) saves the run after every answer (status in_progress) and once at the
  end (completed | abandoned). A write that fails because the database is unreachable is kept in a spool
  (CSAT_SPOOL_DIR, one JSON file per run, else memory) and written again later; the newest state of a run
  replaces an older one. csat_close_stale() closes runs left open by a restart (abandoned / lost).
- Questions: the survey's questions [{node, tag}], or (empty list) every collect_dtmf node with its save_as
  (else node id) as tag. Nodes marked sensitive are never recorded. A run is completed when every question
  got a valid answer (auto mode: the flow reached its end with no question used up); otherwise abandoned,
  with the answers given so far.
- Caller and transferring extension come from the call (party()); unknown values stay empty.
No digits, caller numbers or settings in any log line or event.
"""
import asyncio
import json
import logging
import os
import re
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

log = logging.getLogger("pbx-control.csat")
ENV = os.environ.get
CONFIG_TTL = float(ENV("CSAT_CONFIG_TTL_S", "30"))
FLUSH_S = float(ENV("CSAT_FLUSH_S", "30"))
STALE_S = float(ENV("CSAT_STALE_CHECK_S", "300"))
MEMORY_SPOOL_MAX = 1000
EXT_RE = re.compile(r"^[0-9]{3,6}$")
CALLER_RE = re.compile(r"^\+?[0-9*#]{1,32}$")
TAG_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
VALUE_RE = re.compile(r"^[0-9*#]{1,16}$")
ALIAS_RE = re.compile(r"^[a-z][a-z0-9_.-]{1,31}$")
SIP_USER_RE = re.compile(r"sips?:([^@;>\s]+)@")
NUMBER_RE = re.compile(r"^[0-9]{4}$")
# outcome of the flow (ivr.Session) -> end_reason of an unfinished survey
END_REASONS = {"caller_hangup": "caller_hangup", "routed": "transferred", "transferred": "transferred",
               "emergency": "transferred", "error": "error"}


class Permanent(Exception):
    """The database refused the document itself (bad value): retrying cannot help."""


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _sip_user(v):
    m = SIP_USER_RE.search(v or "")
    return m.group(1) if m else None


def party(e, call=None, is_user=None):
    """(caller_number, transferring_extension) of the call that reached the survey.
    caller: the customer. On a leg the phone system placed (an agent called the customer, Call-Direction
    outbound) that is the called party; otherwise the calling party.
    transferring extension, first that fits: zc_csat_xfer_ext (set by whoever moved the call, e.g. the console),
    the Referred-By user of a SIP REFER (blind transfer from a phone), the last extension this call was bridged
    to (pbx-control's call record), the extension that placed an outbound call. Must look like an extension,
    differ from the caller and (when is_user is given) be a user of the company; else None."""
    if e.get("Call-Direction") == "outbound":
        cands = (e.get("variable_sip_to_user"), e.get("variable_sip_req_user"), e.get("Caller-Callee-ID-Number"))
    else:
        cands = (e.get("Caller-Caller-ID-Number"),)
    caller = next((c for c in cands if c and CALLER_RE.match(c)), None)
    xfer = [e.get("variable_zc_csat_xfer_ext"), _sip_user(e.get("variable_sip_h_Referred-By")),
            _sip_user(e.get("variable_sip_referred_by")), e.get("variable_sip_referred_by_user")]
    exts = list(getattr(call, "extensions", None) or [])
    if exts:
        xfer.append(exts[-1])
    xfer += [e.get("variable_zc_caller_ext"), e.get("variable_zc_from_extension")]
    ext = None
    for c in xfer:
        if c and EXT_RE.match(c) and c != caller and (is_user is None or is_user(c)):
            ext = c
            break
    return caller, ext


class Store:
    """csat_* functions as zen_pbx_provisioner (PG* environment), one connection used from worker threads.
    Without a database (PGPASSWORD unset) there are no surveys."""

    def __init__(self):
        self.conn = None
        self.lock = threading.Lock()
        self.on = bool(ENV("PGPASSWORD"))

    def _conn(self):
        import psycopg  # only when a database is configured
        if self.conn is None or self.conn.closed:
            self.conn = psycopg.connect(
                f"host={ENV('PGHOST', '127.0.0.1')} port={ENV('PGPORT', '5432')} dbname={ENV('PGDATABASE', 'zenconnect')} "
                f"user={ENV('PGUSER', 'zen_pbx_provisioner')} password={ENV('PGPASSWORD', '')} connect_timeout=5",
                autocommit=True)
        return self.conn

    def _one(self, sql, args):
        import psycopg
        with self.lock:
            try:
                with self._conn().cursor() as cur:
                    cur.execute(sql, args)
                    row = cur.fetchone()
                    return row[0] if row else None
            except (psycopg.errors.CheckViolation, psycopg.errors.InvalidParameterValue, psycopg.errors.DataError,
                    psycopg.errors.InvalidTextRepresentation, psycopg.errors.NotNullViolation) as ex:
                raise Permanent(type(ex).__name__) from ex
            except Exception:
                if self.conn is not None:
                    try:
                        self.conn.close()
                    except Exception:  # noqa: BLE001
                        pass
                    self.conn = None
                raise

    def survey_for(self, tid, flow_id):
        v = self._one("SELECT csat_survey_for(%s, %s)", (tid, flow_id))
        return json.loads(v) if isinstance(v, str) else v

    def record(self, tid, flow_id, call_id, doc):
        return self._one("SELECT csat_record(%s, %s, %s, %s::jsonb)", (tid, flow_id, call_id, json.dumps(doc)))

    def close_stale(self):
        return self._one("SELECT csat_close_stale()", ())


class Run:
    """One survey on one call."""

    def __init__(self, csat, cfg, tid, flow_id, version, call_id, number, alias, caller, xfer, nodes):
        self.csat, self.cfg = csat, cfg
        self.tid, self.flow_id, self.version, self.call_id = tid, flow_id, version, call_id
        self.number = number if NUMBER_RE.match(number or "") else None
        self.alias = alias if ALIAS_RE.match(alias or "") else None
        self.caller, self.xfer = caller, xfer
        self.started_at = now_iso()
        self.answers = {}   # tag -> value, in answer order (a repeated question replaces its value)
        self.missed = {}    # tag -> how its attempts were used up (no_input | invalid), unanswered tags only
        qs = cfg.get("questions") or []
        if qs:
            self.questions = {q["node"]: q["tag"] for q in qs if isinstance(q, dict) and TAG_RE.match(str(q.get("tag", "")))}
            self.auto = False
        else:  # every key-collecting node of the flow
            self.questions = {}
            for n in nodes.values():
                if n.get("type") == "collect_dtmf":
                    tag = str(n.get("save_as") or n.get("id") or "").lower()
                    if TAG_RE.match(tag):
                        self.questions[n["id"]] = tag
            self.auto = True
        # never record a node that asks for something sensitive (PIN, card number)
        for nid, n in nodes.items():
            if n.get("sensitive") is True:
                self.questions.pop(nid, None)
        self.chain = None
        self.done = False

    def tag(self, node):
        return self.questions.get(node.get("id")) if isinstance(node, dict) else None

    def doc(self, status, end_reason=None):
        d = {"status": status, "flow_version": self.version if isinstance(self.version, int) and self.version > 0 else None,
             "ivr_number": self.number, "transfer_alias": self.alias, "caller_number": self.caller,
             "transferring_extension": self.xfer, "started_at": self.started_at,
             "answers": [{"tag": t, "value": v} for t, v in self.answers.items()]}
        if status != "in_progress":
            d["end_reason"], d["ended_at"] = end_reason, now_iso()
        return {k: v for k, v in d.items() if v is not None}

    def answer(self, node, digits):
        """A valid key / input on a question (called from ivr.Session.collect)."""
        t = self.tag(node)
        if not t or self.done or not VALUE_RE.match(digits or ""):
            return
        self.answers.pop(t, None)
        self.answers[t] = digits
        self.missed.pop(t, None)
        self._write(self.doc("in_progress"))

    def used_up(self, node, kind):
        """A question's attempts were used up without a valid answer."""
        t = self.tag(node)
        if t and not self.done:
            self.missed.pop(t, None)
            self.missed[t] = kind if kind in ("no_input", "invalid") else "no_input"

    def status(self, outcome):
        if self.auto:
            complete = outcome == "hangup" and bool(self.answers) and not self.missed
        else:
            complete = bool(self.questions) and set(self.answers) >= set(self.questions.values())
        if complete:
            return "completed", "finished"
        if outcome == "hangup":  # the flow ended normally, but a question was left without an answer
            return "abandoned", (list(self.missed.values())[-1] if self.missed else "no_input")
        return "abandoned", END_REASONS.get(outcome, "error")

    async def finish(self, outcome):
        if self.done:
            return
        self.done = True
        st, why = self.status(outcome)
        self._write(self.doc(st, why))
        await self.chain

    def _write(self, doc):
        prev = self.chain

        async def go():
            if prev is not None:
                try:
                    await prev
                except Exception:  # noqa: BLE001
                    pass
            await self.csat.save(self.tid, self.flow_id, self.call_id, doc)
        self.chain = asyncio.ensure_future(go())


class Csat:
    def __init__(self, store=None, spool_dir=None):
        self.store = store or Store()
        self.spool_dir = Path(spool_dir) if spool_dir else (Path(ENV("CSAT_SPOOL_DIR")) if ENV("CSAT_SPOOL_DIR") else None)
        self.cache = {}       # (tid, flow) -> (time, settings or None)
        self.memory = {}      # (tid, flow, call) -> doc not yet written (no spool directory)
        self.loop_task = None
        self.warned = set()

    @property
    def on(self):
        return bool(getattr(self.store, "on", False))

    async def _db(self, fn, *args):
        return await asyncio.get_running_loop().run_in_executor(None, fn, *args)

    async def config(self, tid, flow_id):
        if not self.on or not tid or not flow_id:
            return None
        key = (tid, flow_id)
        hit = self.cache.get(key)
        if hit and time.monotonic() - hit[0] < CONFIG_TTL:
            return hit[1]
        try:
            cfg = await self._db(self.store.survey_for, tid, flow_id)
        except Exception as ex:  # noqa: BLE001
            log.warning("csat settings of flow %s not readable (%s); using the last known", flow_id, type(ex).__name__)
            return hit[1] if hit else None
        self.cache[key] = (time.monotonic(), cfg if isinstance(cfg, dict) else None)
        return self.cache[key][1]

    async def begin(self, s, e, call=None, is_user=None):
        """A Run for ivr.Session s when its flow has a switched-on survey, else None."""
        cfg = await self.config(s.tid, s.flow_id)
        if not cfg:
            return None
        self.ensure_loop()
        caller, xfer = party(e, call, is_user)
        r = Run(self, cfg, s.tid, s.flow_id, s.version, s.u, s.number or e.get("variable_zc_ivr_number"),
                e.get("variable_zc_csat_alias"), caller, xfer, s.nodes)
        log.info("call %s: CSAT survey of flow %s (%d questions)", s.u, s.flow_id, len(r.questions))
        return r

    # --- writing, with a spool for database outages
    def _spool_path(self, tid, flow_id, call_id):
        return self.spool_dir / f"{tid}_{flow_id}_{call_id}.json"

    def _keep(self, tid, flow_id, call_id, doc):
        if self.spool_dir:
            try:
                self.spool_dir.mkdir(parents=True, exist_ok=True)
                p = self._spool_path(tid, flow_id, call_id)
                tmp = p.with_suffix(".tmp")
                tmp.write_text(json.dumps({"tenant_id": tid, "flow_id": flow_id, "call_id": call_id, "doc": doc}))
                os.replace(tmp, p)
                return
            except OSError as ex:
                log.error("csat spool not writable (%s); keeping the run in memory", type(ex).__name__)
        if len(self.memory) >= MEMORY_SPOOL_MAX and (tid, flow_id, call_id) not in self.memory:
            log.error("csat memory spool full; a survey run is lost")
            return
        self.memory[(tid, flow_id, call_id)] = doc

    def _forget(self, tid, flow_id, call_id):
        self.memory.pop((tid, flow_id, call_id), None)
        if self.spool_dir:
            try:
                self._spool_path(tid, flow_id, call_id).unlink()
            except OSError:
                pass

    async def save(self, tid, flow_id, call_id, doc):
        try:
            res = await self._db(self.store.record, tid, flow_id, call_id, doc)
        except Permanent as ex:
            log.error("csat run of call %s refused by the database (%s); dropped", call_id, ex)
            self._forget(tid, flow_id, call_id)
            return "refused"
        except Exception as ex:  # noqa: BLE001
            if "db" not in self.warned:
                self.warned.add("db")
                log.warning("csat database not reachable (%s); runs are kept and written later", type(ex).__name__)
            self._keep(tid, flow_id, call_id, doc)
            return "kept"
        self.warned.discard("db")
        self._forget(tid, flow_id, call_id)
        return res

    async def flush(self):
        """Write kept runs again (spool files first, then memory). Returns how many were written."""
        items = []
        if self.spool_dir and self.spool_dir.is_dir():
            for p in sorted(self.spool_dir.glob("*.json")):
                try:
                    j = json.loads(p.read_text())
                    items.append((j["tenant_id"], j["flow_id"], j["call_id"], j["doc"]))
                except (OSError, ValueError, KeyError):
                    log.error("csat spool file %s unreadable; removed", p.name)
                    p.unlink(missing_ok=True)
        items += [(k[0], k[1], k[2], d) for k, d in list(self.memory.items())]
        n = 0
        for tid, flow_id, call_id, doc in items:
            if await self.save(tid, flow_id, call_id, doc) == "kept":
                break  # still down: try again later
            n += 1
        return n

    def ensure_loop(self):
        if self.loop_task is None or self.loop_task.done():
            self.loop_task = asyncio.ensure_future(self._loop())

    async def _loop(self):
        last_stale = 0.0
        while True:
            try:
                await self.flush()
                if time.monotonic() - last_stale >= STALE_S:
                    last_stale = time.monotonic()
                    n = await self._db(self.store.close_stale)
                    if n:
                        log.info("csat: closed %s survey runs left open", n)
            except Exception as ex:  # noqa: BLE001
                log.debug("csat housekeeping: %s", type(ex).__name__)
            await asyncio.sleep(FLUSH_S)
