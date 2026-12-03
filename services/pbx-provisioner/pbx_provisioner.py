#!/usr/bin/env python3
"""pbx-provisioner: keeps FreeSWITCH's tenant directory and dial plans in step with PostgreSQL.

* Consumes zc.<tenant>.pbx.extension.created|updated|deleted (CloudEvents, ADR 0003) from JetStream
  stream ZC_PBX with the durable consumer pbx-provisioner-ext. The event is only a trigger: the
  current subscribers are always re-read from PostgreSQL (role zen_pbx_provisioner, no HA1 access).
* Re-renders /etc/freeswitch/zen (directory, tenant contexts, public routing), debounced (~2 s),
  then `reloadxml` over the FreeSWITCH event socket on loopback. Deleted extensions also get their
  registrations flushed. Messages are acked only after a successful render + reload.
* Voicemail PINs are generated here for new extensions into the 600 credentials file; nothing
  secret is ever read from or written to NATS.
* Full resync every RESYNC_S seconds as a safety net. GET /healthz, /readyz on 127.0.0.1:HEALTH_PORT.
"""
import asyncio
import json
import logging
import os
import re
import secrets
import signal
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import nats
import psycopg
from nats.js.api import AckPolicy, ConsumerConfig, StorageType, StreamConfig
from nats.js.errors import NotFoundError

import render

log = logging.getLogger("pbx-provisioner")
logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")

ENV = os.environ.get
NATS_URL = ENV("NATS_URL", "nats://127.0.0.1:4222")
STREAM = "ZC_PBX"
DURABLE = "pbx-provisioner-ext"
FILTER = "zc.*.pbx.extension.*"
TYPES = {"zc.pbx.extension.created", "zc.pbx.extension.updated", "zc.pbx.extension.deleted"}
OUT = Path(ENV("OUT_DIR", "/zen-generated"))
CREDS = Path(ENV("CREDS_FILE", "/secrets/sip-credentials.json"))
SPEC = Path(ENV("SPEC_FILE", "/config/tenants.json"))
DEBOUNCE_S = float(ENV("DEBOUNCE_S", "2"))
MAX_DELAY_S = float(ENV("MAX_DELAY_S", "5"))
RESYNC_S = float(ENV("RESYNC_S", "60"))
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
EXT_RE = re.compile(rf"^{render.EXT_RE}$")

STATE = {"nats": False, "render_ok": False, "last_render": None, "tenants": {},
         "reload_pending": True}  # reload once at start-up: FreeSWITCH may predate the files


# ----------------------------------------------------------------------------- data
def db_conninfo():
    return (f"host={ENV('PGHOST', '127.0.0.1')} port={ENV('PGPORT', '5432')} dbname={ENV('PGDATABASE', 'zenconnect')} "
            f"user={ENV('PGUSER', 'zen_pbx_provisioner')} password={ENV('PGPASSWORD', '')} connect_timeout=5")


def read_db():
    with psycopg.connect(db_conninfo()) as conn, conn.cursor() as cur:
        cur.execute("SELECT id::text, slug, sip_domain FROM tenants WHERE sip_domain IS NOT NULL ORDER BY sip_domain")
        tenants = {tid: {"id": tid, "slug": slug, "sip_domain": dom, "extensions": []} for tid, slug, dom in cur}
        cur.execute("SELECT tenant_id::text, username, coalesce(display_name, ''), record_calls "
                    "FROM sip_subscribers ORDER BY username")
        for tid, user, name, rec in cur:
            if tid in tenants:
                tenants[tid]["extensions"].append({"ext": user, "name": name, "record_calls": rec})
    return tenants


def load_features():
    """Ring groups / time conditions per domain. tenants.json is the seed file and, until a PBX
    feature API exists, still the source of these dial-plan features."""
    try:
        spec = json.loads(SPEC.read_text())
    except FileNotFoundError:
        return {}
    return {t["sip_domain"]: {"ring_groups": t.get("ring_groups", []),
                              "time_conditions": t.get("time_conditions", [])} for t in spec.get("tenants", [])}


def write_atomic(path, text, mode=0o644):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def ensure_pins(tenants):
    creds = json.loads(CREDS.read_text()) if CREDS.exists() else {}
    changed = False
    for t in tenants.values():
        dom = creds.setdefault(t["sip_domain"], {})
        for e in t["extensions"]:
            entry = dom.setdefault(e["ext"], {})
            if "vm_pin" not in entry:
                entry["vm_pin"] = f"{secrets.randbelow(10**6):06d}"
                changed = True
    if changed:
        write_atomic(CREDS, json.dumps(creds, indent=2, sort_keys=True) + "\n", 0o600)
    return {d: {u: v.get("vm_pin", "") for u, v in users.items()} for d, users in creds.items()}


def render_all():
    """Read DB, render every tenant. Returns True if any file changed."""
    tenants = read_db()
    features = load_features()
    pins = ensure_pins(tenants)
    wanted = {}
    for t in tenants.values():
        t.update(features.get(t["sip_domain"], {"ring_groups": [], "time_conditions": []}))
        dom = t["sip_domain"]
        wanted[OUT / "directory" / f"{dom}.xml"] = render.directory_xml(t, pins.get(dom, {}))
        wanted[OUT / "dialplan" / f"{dom}.xml"] = render.dialplan_xml(t)
        wanted[OUT / "public" / f"{dom}.xml"] = render.public_xml(t)
    changed = False
    for path, text in wanted.items():
        if not path.exists() or path.read_text() != text:
            write_atomic(path, text)
            changed = True
    for sub in ("directory", "dialplan", "public"):
        (OUT / sub).mkdir(parents=True, exist_ok=True)
        for old in (OUT / sub).glob("*.xml"):
            if old not in wanted:
                old.unlink()
                changed = True
    STATE["tenants"] = {tid: t["sip_domain"] for tid, t in tenants.items()}
    n = sum(len(t["extensions"]) for t in tenants.values())
    log.info("rendered %d tenants / %d extensions (changed=%s)", len(tenants), n, changed)
    return changed


# ----------------------------------------------------------------------------- FreeSWITCH ESL
async def esl_api(cmd):
    reader, writer = await asyncio.wait_for(
        asyncio.open_connection(ENV("FS_ESL_HOST", "127.0.0.1"), int(ENV("FS_ESL_PORT", "8021"))), 5)

    async def frame():
        headers = {}
        while True:
            line = (await reader.readline()).decode().rstrip("\r\n")
            if not line:
                if headers:
                    break
                continue
            k, _, v = line.partition(":")
            headers[k.strip()] = v.strip()
        body = b""
        if "Content-Length" in headers:
            body = await reader.readexactly(int(headers["Content-Length"]))
        return headers, body.decode()

    try:
        await frame()  # auth/request
        writer.write(f"auth {ENV('FS_ESL_PASSWORD', '')}\n\n".encode())
        await writer.drain()
        h, _ = await frame()
        if not h.get("Reply-Text", "").startswith("+OK"):
            raise RuntimeError("ESL auth failed")
        writer.write(f"api {cmd}\n\n".encode())
        await writer.drain()
        _, body = await asyncio.wait_for(frame(), 15)
        return body.strip()
    finally:
        writer.close()


async def apply(deleted=()):
    loop = asyncio.get_running_loop()
    if await loop.run_in_executor(None, render_all):
        STATE["reload_pending"] = True
    # Reload until one succeeds: if FreeSWITCH was not reachable when the files changed (e.g. it
    # started with an empty config dir), a later unchanged render must still load them.
    if STATE["reload_pending"]:
        out = await esl_api("reloadxml")
        if "+OK" not in out:
            raise RuntimeError(f"reloadxml: {out[:200]}")
        STATE["reload_pending"] = False
        log.info("FreeSWITCH reloadxml ok")
    for tid, ext in deleted:
        dom = STATE["tenants"].get(tid)
        if dom:
            await esl_api(f"sofia profile internal flush_inbound_reg {ext}@{dom}")
            log.info("flushed registrations of deleted extension %s@%s", ext, dom)
    STATE["render_ok"] = True
    STATE["last_render"] = time.time()


# ----------------------------------------------------------------------------- events
def validate(msg):
    """Returns (event, None) or (None, reason). Never logs the payload."""
    parts = msg.subject.split(".")
    if len(parts) != 5 or parts[0] != "zc" or parts[2] != "pbx" or parts[3] != "extension":
        return None, "bad subject"
    try:
        ev = json.loads(msg.data)
    except ValueError:
        return None, "not JSON"
    if ev.get("specversion") != "1.0" or not ev.get("id"):
        return None, "not CloudEvents 1.0"
    if ev.get("type") not in TYPES or ev["type"] != f"zc.pbx.extension.{parts[4]}":
        return None, "type does not match subject"
    if ev.get("tenantid") != parts[1] or not UUID_RE.match(parts[1]):
        return None, "tenantid does not match subject"
    ext = str((ev.get("data") or {}).get("extension", ""))
    if not EXT_RE.match(ext):
        return None, "bad data.extension"
    return ev, None


class Health(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/healthz":
            ok = True
        elif self.path == "/readyz":
            ok = STATE["nats"] and STATE["render_ok"]
        else:
            self.send_error(404)
            return
        body = json.dumps({"status": "ok" if ok else "unavailable"}).encode()
        self.send_response(200 if ok else 503)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def watchdog():
    """Exit (Docker restarts the container) when the event loop stops making progress: the periodic
    resync renders every RESYNC_S, so no render for 5 minutes means the service is stuck."""
    while True:
        time.sleep(15)
        last = STATE["last_render"]
        if last is not None and time.time() - last > max(300, 5 * RESYNC_S):
            log.error("no render for %.0f s: event loop stuck, exiting for a restart", time.time() - last)
            os._exit(1)


async def main():
    threading.Thread(target=watchdog, daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", int(ENV("HEALTH_PORT", "8098"))), Health)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    async def on_disc():
        STATE["nats"] = False
        log.warning("NATS disconnected")

    async def on_reconn():
        STATE["nats"] = True
        log.info("NATS reconnected")

    nc = await nats.connect(servers=[NATS_URL], user=ENV("NATS_APP_USER"), password=ENV("NATS_APP_PASSWORD"),
                            name="pbx-provisioner", max_reconnect_attempts=-1,
                            disconnected_cb=on_disc, reconnected_cb=on_reconn)
    STATE["nats"] = True
    js = nc.jetstream()
    # Only event subjects: zc.*.pbx.cmd.* (e.g. device_check_sync) must stay out of every stream,
    # or JetStream would answer those requests with a PubAck (ADR 0005 §8).
    # telephony owns ZC_PBX: extension, trunk and DID events (ADR 0004); never pbx.cmd.*
    subjects = ["zc.*.pbx.did.*", "zc.*.pbx.extension.*", "zc.*.pbx.trunk.*"]
    try:
        info = await js.stream_info(STREAM)
        if sorted(info.config.subjects or []) != subjects:
            info.config.subjects = subjects
            await js.update_stream(info.config)
            log.info("updated stream %s subjects -> %s", STREAM, subjects)
    except NotFoundError:
        await js.add_stream(StreamConfig(name=STREAM, subjects=subjects, storage=StorageType.FILE,
                                         max_age=7 * 24 * 3600))
        log.info("created stream %s", STREAM)
    sub = await js.pull_subscribe(FILTER, durable=DURABLE, stream=STREAM,
                                  config=ConsumerConfig(ack_policy=AckPolicy.EXPLICIT, ack_wait=30, max_deliver=10))
    log.info("consuming %s as %s", FILTER, DURABLE)

    while True:  # initial full render (FreeSWITCH may still be starting)
        try:
            await apply()
            break
        except Exception as e:  # noqa: BLE001
            log.warning("initial render/reload failed, retrying: %s", e)
            await asyncio.sleep(3)

    # SIGHUP (sent by deploy/compose/provision.py after seeding) forces an immediate resync.
    force = asyncio.Event()
    asyncio.get_running_loop().add_signal_handler(signal.SIGHUP, force.set)

    pending, deleted = [], []
    first = last = 0.0
    last_resync = time.monotonic()
    while True:
        if force.is_set():
            force.clear()
            last_resync = -RESYNC_S  # resync now (below)
        try:
            # bounded: after a NATS restart a pull request can be lost and fetch would wait forever
            msgs = await asyncio.wait_for(sub.fetch(20, timeout=0.5), 5)
        except (asyncio.TimeoutError, nats.errors.TimeoutError):
            msgs = []
        except Exception as e:  # noqa: BLE001  (disconnected, consumer recreated, ...)
            log.warning("fetch failed (%s); retrying", type(e).__name__)
            await asyncio.sleep(1)
            msgs = []
        now = time.monotonic()
        for m in msgs:
            ev, reason = validate(m)
            if ev is None:
                log.warning("rejecting message on %s: %s", m.subject, reason)
                await m.term()
                continue
            log.info("event %s %s ext %s", ev["type"], ev["tenantid"], ev["data"]["extension"])
            if not pending:
                first = now
            pending.append(m)
            last = now
            if ev["type"].endswith(".deleted"):
                deleted.append((ev["tenantid"], ev["data"]["extension"]))
        if pending and (now - last >= DEBOUNCE_S or now - first >= MAX_DELAY_S):
            try:
                await apply(deleted)
                for m in pending:
                    await m.ack()
            except Exception as e:  # noqa: BLE001
                STATE["render_ok"] = False
                log.error("apply failed, will redeliver: %s", e)
                for m in pending:
                    await m.nak(delay=2)
            pending, deleted = [], []
            last_resync = now
        elif now - last_resync >= RESYNC_S:
            try:
                await apply()
            except Exception as e:  # noqa: BLE001
                STATE["render_ok"] = False
                log.error("resync failed: %s", e)
            last_resync = now


if __name__ == "__main__":
    asyncio.run(main())
