"""Feature codes that change something (migrations 048/049, services/pbx-provisioner/docs/feature-codes.md).

The dial plan (pbx-provisioner features.py) parks the caller in "zc_feature" with
  zc_feature      status | acd_login | acd_logout | hotdesk_login | hotdesk_logout
  zc_feature_arg  the new status (status), the extension to log in as (hotdesk_login)
  zc_hd_pin       the PIN typed on the phone (hotdesk_login; removed from the channel once read)
  zc_caller_ext   the calling extension (only the company's own phones get this far)
and fires CUSTOM zc::feature. This module does the work and sends the call to zc_feature_ok or
zc_feature_failed (a short tone, then hang up). Nothing is published for a refusal; it is logged.

  status          pbx_feature_set_status() in 049 (extension_settings.manual_status, status_until cleared),
                  pushed into ExtStatus at once, then zc.<tid>.pbx.extension.updated so the provisioner
                  renders and writes ext-status.json again (an extension without settings gets a row).
  acd_login/out   zc.<tid>.queue.cmd.agent_state {extension, state: available | logged_out, reason}.
  hotdesk_login   the PIN must be the extension's voicemail PIN (FreeSWITCH directory vm-password, the
                  same PIN the voicemail asks for); 5 wrong PINs for an extension in 15 minutes lock it for
                  15 minutes. Row in pbx_hotdesk_sessions (one person per desk phone and one desk phone per
                  person: older rows are replaced), then the FreeSWITCH hashes the dial plan reads:
                    zchd/<person>@<domain>  = desk phone extension  (calls to the person also ring it)
                    zchdr/<desk>@<domain>   = person's extension    (calls from it show the person)
  hotdesk_logout  the calling desk phone's row and hashes are removed.
  conference_join (056, the 7000 access number; any caller, not only the company's phones) zc_feature_arg is
                  the room keyed, zc_conf_pin the PIN keyed (removed from the channel once read). The PIN is
                  checked against pbx_conference_rooms' scrypt hashes: the organizer PIN joins as moderator (and
                  starts the room), the participant PIN - or # alone when the room has none - joins with
                  wait-mod (music until the organizer is in). 5 wrong PINs for a room in 15 minutes lock its PIN
                  entry for 15 minutes; a full room (max_members) refuses. The call goes on to
                  zc_conference_enter with zc_conf_name / zc_conf_role / zc_conf_flags set here; rooms never
                  dial out.
The hashes are rebuilt from the table every RECONCILE_S seconds and after every event-socket
(re)connect, so a FreeSWITCH restart, a pbx-control restart or a session ended in web-admin heal.
"""
import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import threading
import time

log = logging.getLogger("pbx-control")
ENV = os.environ.get
EXT_RE = re.compile(r"^[0-9]{3,6}$")
PIN_RE = re.compile(r"^[0-9]{4,10}$")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
STATUSES = ("auto", "available", "away", "dnd", "out_of_office", "lunch", "business_trip")  # 063: last two
FEATURES = ("status", "acd_login", "acd_logout", "hotdesk_login", "hotdesk_logout", "conference_join")
ROOM_RE = re.compile(r"^[0-9]{3,8}$")
CONF_PIN_RE = re.compile(r"^[0-9]{4,10}$")
SCRYPT_RE = re.compile(r"^scrypt\$16384\$8\$1\$([A-Za-z0-9+/]{22}={0,2})\$([A-Za-z0-9+/]{43}=?)$")
RECONCILE_S = float(ENV("HOTDESK_RECONCILE_S", "30"))
PIN_MAX_FAILS = 5
PIN_WINDOW_S = 15 * 60
REALMS = ("zchd", "zchdr")


class Db:
    """pbx_feature_set_status() and pbx_hotdesk_sessions as zen_pbx_provisioner (PG* environment), one
    connection used from worker threads. Without PGPASSWORD the database features answer "failed"."""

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

    def run(self, fn):
        with self.lock:
            try:
                return fn(self._conn())
            except Exception:
                if self.conn is not None:
                    try:
                        self.conn.close()
                    except Exception:  # noqa: BLE001
                        pass
                    self.conn = None
                raise

    def set_status(self, tid, ext, status):
        def q(conn):
            with conn.cursor() as cur:
                cur.execute("SELECT pbx_feature_set_status(%s, %s, %s)", (tid, ext, status))
                return cur.fetchone()[0]
        return self.run(q)

    def park_codes(self, tid):
        """The company's park codes {park_auto, unpark_slot: code or None} (view of 048; ZenConnect codes before it)."""
        def q(conn):
            with conn.cursor() as cur:
                cur.execute("SELECT to_regclass('public.pbx_feature_codes_v') IS NOT NULL")
                if not cur.fetchone()[0]:
                    return {"park_auto": "*70"}
                cur.execute("SELECT key, code FROM pbx_feature_codes_v WHERE tenant_id = %s AND key IN ('park_auto', 'unpark_slot')", (tid,))
                return dict(cur.fetchall())
        return self.run(q)

    def hotdesk_login(self, tid, desk, user):
        """Replace any session of this desk phone or this person; True when the row was written."""
        def q(conn):
            with conn.transaction(), conn.cursor() as cur:
                cur.execute("SELECT username, id FROM sip_subscribers WHERE tenant_id = %s AND username IN (%s, %s)",
                            (tid, desk, user))
                ids = dict(cur.fetchall())
                if desk not in ids or user not in ids:
                    return False
                cur.execute("DELETE FROM pbx_hotdesk_sessions WHERE tenant_id = %s AND "
                            "(desk_subscriber_id IN (%s, %s) OR user_subscriber_id IN (%s, %s))",
                            (tid, ids[desk], ids[user], ids[desk], ids[user]))
                cur.execute("INSERT INTO pbx_hotdesk_sessions (tenant_id, desk_subscriber_id, user_subscriber_id) "
                            "VALUES (%s, %s, %s)", (tid, ids[desk], ids[user]))
                return True
        return self.run(q)

    def hotdesk_logout(self, tid, desk):
        def q(conn):
            with conn.cursor() as cur:
                cur.execute("DELETE FROM pbx_hotdesk_sessions h USING sip_subscribers s WHERE h.tenant_id = %s "
                            "AND s.id = h.desk_subscriber_id AND s.tenant_id = h.tenant_id AND s.username = %s", (tid, desk))
                return cur.rowcount
        return self.run(q)

    def conference_room(self, tid, room):
        """{organizer, participant, max_members, end_with_organizer} of an enabled room, or None."""
        def q(conn):
            with conn.cursor() as cur:
                cur.execute("SELECT organizer_pin_hash, participant_pin_hash, max_members, end_with_organizer "
                            "FROM pbx_conference_rooms WHERE tenant_id = %s AND room = %s AND enabled", (tid, room))
                r = cur.fetchone()
                return None if r is None else {"organizer": r[0], "participant": r[1], "max_members": r[2],
                                               "end_with_organizer": bool(r[3])}
        return self.run(q)

    def hotdesk_all(self):
        """[(tenant_id, domain, desk extension, person's extension)]"""
        def q(conn):
            with conn.cursor() as cur:
                cur.execute("SELECT h.tenant_id::text, d.domain, d.username, u.username FROM pbx_hotdesk_sessions h "
                            "JOIN sip_subscribers d ON d.id = h.desk_subscriber_id "
                            "JOIN sip_subscribers u ON u.id = h.user_subscriber_id")
                return list(cur.fetchall())
        return self.run(q)


def scrypt_ok(stored, pin):
    """PIN against a 056 hash "scrypt$16384$8$1$<salt b64>$<key b64>" (web-admin writes them), constant time."""
    m = SCRYPT_RE.match(stored or "")
    if not m or not isinstance(pin, str):
        return False
    try:
        salt, want = base64.b64decode(m.group(1)), base64.b64decode(m.group(2))
        got = hashlib.scrypt(pin.encode(), salt=salt, n=16384, r=8, p=1, maxmem=64 * 1024 * 1024, dklen=len(want))
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(got, want)


def conf_name(room, dom):
    return f"zcc-{room}-{dom}"


def hash_entries(rows):
    """{"zchd/<user>@<dom>": desk, "zchdr/<desk>@<dom>": user} for session rows."""
    out = {}
    for _tid, dom, desk, user in rows:
        if EXT_RE.match(desk or "") and EXT_RE.match(user or "") and dom and "/" not in dom:
            out[f"zchd/{user}@{dom}"] = desk
            out[f"zchdr/{desk}@{dom}"] = user
    return out


class FeatureCodes:
    def __init__(self, ctl, new_id, now, db=None):
        self.ctl = ctl
        self.new_id, self.now = new_id, now   # pbx_control.uuid7 / now_iso (CloudEvents id and time)
        self.db = db or Db()
        self.pushed = {}      # "realm/key" -> value FreeSWITCH has
        self.fails = {}       # (tid, ext) -> [times of wrong PINs]
        self.wake = asyncio.Event()
        self.esl_seen = False

    async def _db(self, fn, *args):
        return await asyncio.get_running_loop().run_in_executor(None, fn, *args)

    # --- the event
    async def on_event(self, e):
        u = e.get("Unique-ID") or ""
        tid = e.get("variable_zc_tenant_id") or e.get("variable_zen_tenant_id") or ""
        feat = e.get("variable_zc_feature") or ""
        arg = e.get("variable_zc_feature_arg") or ""
        ext = e.get("variable_zc_caller_ext") or ""
        if not UUID_RE.match(u) or not UUID_RE.match(tid) or feat not in FEATURES:
            return
        dom = self.ctl.domain(tid)
        ok = False
        if feat == "conference_join":
            await self.conference_join(u, tid, dom, arg, e.get("variable_zc_conf_pin") or "")
            return
        try:
            if not dom or not EXT_RE.match(ext):
                log.info("feature %s on %s: no calling extension, refused", feat, u)
            elif feat == "status":
                ok = await self.set_status(tid, dom, ext, arg)
            elif feat in ("acd_login", "acd_logout"):
                ok = await self.agent_state(tid, ext, "available" if feat == "acd_login" else "logged_out")
            elif feat == "hotdesk_login":
                pin = e.get("variable_zc_hd_pin") or ""
                await self.ctl.esl.api(f"uuid_setvar {u} zc_hd_pin")  # never keep the PIN on the channel
                ok = await self.hotdesk_login(tid, dom, ext, arg, pin)
            elif feat == "hotdesk_logout":
                ok = await self.hotdesk_logout(tid, dom, ext)
        except Exception as ex:  # noqa: BLE001
            log.error("feature %s for %s failed: %s", feat, ext, ex)
            ok = False
        if dom:
            await self.ctl.esl.api(f"uuid_transfer {u} {'zc_feature_ok' if ok else 'zc_feature_failed'} XML {dom}")

    # --- status
    async def set_status(self, tid, dom, ext, status):
        if status not in STATUSES:
            return False
        version = await self._db(self.db.set_status, tid, ext, status)
        if version is None:
            return False
        x = self.ctl.xs.entry(dom, ext)
        if x is not None:  # takes effect now; the provisioner's next ext-status.json says the same
            x["manual_status"], x["status_until"] = status, None
            self.ctl.xs.wake.set()
        try:
            await self.ctl.publish_domain(tid, "pbx", "extension.updated",
                                          {"extension": ext, "domain": dom, "settings_version": version,
                                           "reason": "feature_code_status"}, ext)
        except Exception as ex:  # noqa: BLE001  (the provisioner's resync catches up)
            log.warning("extension.updated for %s@%s not published: %s", ext, dom, ex)
        log.info("feature code: %s@%s status -> %s", ext, dom, status)
        return True

    # --- queues
    async def agent_state(self, tid, ext, state, *, reason="feature_code"):
        body = {"specversion": "1.0", "id": self.new_id(), "type": "zc.queue.cmd.agent_state",
                "source": "service/pbx-control", "time": self.now(), "tenantid": tid,
                "datacontenttype": "application/json", "dataschema": "zc.queue.cmd.agent_state/v1",
                "data": {"extension": ext, "state": state, "reason": reason}}
        try:
            m = await self.ctl.nc.request(f"zc.{tid}.queue.cmd.agent_state", json.dumps(body).encode(), timeout=2)
            rep = json.loads(m.data)
        except Exception:  # noqa: BLE001
            rep = {"ok": False, "code": "no_acd"}
        log.info("%s: %s queue state %s -> %s", reason, ext, state, "ok" if rep.get("ok") else rep.get("code"))
        # A status change can belong to a user with no ACD seat. Only a dialed code needs
        # to report that condition as a failure.
        if reason == "extension_status" and rep.get("code") in ("not_found", "agent_disabled"):
            return True
        return bool(rep.get("ok"))

    # --- hot desking
    def locked(self, tid, user, now=None, key=None):
        now = now or time.monotonic()
        key = key or (tid, user)
        recent = [t for t in self.fails.get(key, []) if now - t < PIN_WINDOW_S]
        self.fails[key] = recent
        return len(recent) >= PIN_MAX_FAILS

    async def pin_ok(self, dom, user, pin):
        if not PIN_RE.match(pin or ""):
            return False
        want = (await self.ctl.esl.api(f"user_data {user}@{dom} param vm-password")).strip()
        return bool(PIN_RE.match(want)) and hmac.compare_digest(want, pin)

    async def hotdesk_login(self, tid, dom, desk, user, pin):
        if not EXT_RE.match(user or "") or user == desk:
            return False
        if self.locked(tid, user):
            log.warning("hot desk: %s@%s locked after wrong PINs (from %s)", user, dom, desk)
            return False
        if not await self.pin_ok(dom, user, pin):
            self.fails.setdefault((tid, user), []).append(time.monotonic())
            log.warning("hot desk: wrong PIN for %s@%s from %s", user, dom, desk)
            return False
        self.fails.pop((tid, user), None)
        if not await self._db(self.db.hotdesk_login, tid, desk, user):
            return False
        await self.reconcile()
        log.info("hot desk: %s logged in on %s@%s", user, desk, dom)
        return True

    async def hotdesk_logout(self, tid, dom, desk):
        n = await self._db(self.db.hotdesk_logout, tid, desk)
        await self.reconcile()
        log.info("hot desk: %s@%s logged out (%d)", desk, dom, n)
        return True

    # --- conference rooms (056)
    async def conference_join(self, u, tid, dom, room, pin):
        await self.ctl.esl.api(f"uuid_setvar {u} zc_conf_pin")  # never keep the PIN on the channel
        joined = None
        try:
            if dom:
                joined = await self.conference_check(tid, dom, room, pin)
        except Exception as ex:  # noqa: BLE001
            log.error("conference %s: join failed: %s", room, ex)
        if not dom:
            return
        if joined is None:
            await self.ctl.esl.api(f"uuid_transfer {u} zc_feature_failed XML {dom}")
            return
        name, role, flags = joined
        await self.ctl.esl.api(f"uuid_setvar_multi {u} zc_conf_name={name};zc_conf_role={role};zc_conf_flags={flags}")
        await self.ctl.esl.api(f"uuid_transfer {u} zc_conference_enter XML {dom}")

    async def conference_check(self, tid, dom, room, pin):
        """(conference name, role, member flags) when the PIN opens the room, else None."""
        if not ROOM_RE.match(room or "") or not (pin == "" or CONF_PIN_RE.match(pin)):
            return None
        key = ("conference", tid, room)
        if self.locked(*key[1:], key=key):
            log.warning("conference %s@%s: PIN entry locked after wrong PINs", room, dom)
            return None
        r = await self._db(self.db.conference_room, tid, room)
        if r is None:
            log.info("conference %s@%s: no such room", room, dom)
            self.fails.setdefault(key, []).append(time.monotonic())
            return None
        if pin and scrypt_ok(r["organizer"], pin):
            role, flags = "moderator", "moderator|endconf" if r["end_with_organizer"] else "moderator"
        elif (pin and r["participant"] and scrypt_ok(r["participant"], pin)) or (not pin and not r["participant"]):
            role, flags = "member", "wait-mod"
        else:
            self.fails.setdefault(key, []).append(time.monotonic())
            log.warning("conference %s@%s: wrong PIN", room, dom)
            return None
        self.fails.pop(key, None)
        name = conf_name(room, dom)
        out = (await self.ctl.esl.api(f"conference {name} count")).strip()
        members = int(out) if out.isdigit() else 0
        if members >= int(r["max_members"]):
            log.info("conference %s@%s: full (%d)", room, dom, members)
            return None
        log.info("conference %s@%s: %s joins (%d in)", room, dom, role, members)
        return name, role, flags

    async def set(self, k, v):
        realm, key = k.split("/", 1)
        await self.ctl.esl.api(f"hash insert/{realm}/{key}/{v}" if v is not None else f"hash delete/{realm}/{key}")

    async def adopt(self):
        """Entries FreeSWITCH already has (an earlier pbx-control run), so stale ones get deleted."""
        pushed = {}
        for realm in REALMS:
            for line in (await self.ctl.esl.api(f"hash_dump db {realm}")).splitlines():
                parts = line.strip().split("/", 2)
                if len(parts) == 3 and parts[0] == "D" and parts[1].startswith(realm + "_"):
                    pushed[f"{realm}/{parts[1][len(realm) + 1:]}"] = None
        self.pushed = pushed

    async def reconcile(self):
        if not self.db.on:
            return
        want = hash_entries(await self._db(self.db.hotdesk_all))
        for k, v in want.items():
            if self.pushed.get(k) != v:
                await self.set(k, v)
                self.pushed[k] = v
        for k in [k for k in self.pushed if k not in want]:
            await self.set(k, None)
            del self.pushed[k]

    async def run(self, state):
        while True:
            try:
                await asyncio.wait_for(self.wake.wait(), RECONCILE_S)
            except asyncio.TimeoutError:
                pass
            self.wake.clear()
            if not state.get("esl"):
                self.esl_seen = False
                continue
            try:
                if not self.esl_seen:
                    await self.adopt()
                    self.esl_seen = True
                await self.reconcile()
            except Exception as ex:  # noqa: BLE001
                log.warning("hot desk sync failed: %s", ex)
