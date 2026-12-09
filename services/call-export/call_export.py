#!/usr/bin/env python3
"""call-export: optional exports of call data that leave the appliance. Everything is OFF by default.

1. 3CX-compatible CDR over an Active Socket (migration 055): every call of a company whose cdr_export_settings
   are enabled is formatted as one 27-field line (threecx_cdr.py) and written to the company's collector over TCP
   (the appliance connects out, like 3CX's "Active Socket" mode). Needs CALL_EXPORT_CDR_SOCKET=on and the
   collector's host:port in CALL_EXPORT_CDR_ALLOW.
2. Post-call CSAT webhook (migration 054): every finished survey of a survey with webhook_enabled is POSTed as
   JSON (zenconnect.csat/v1). Needs CALL_EXPORT_CSAT_WEBHOOK=on and the URL's prefix in CALL_EXPORT_WEBHOOK_ALLOW.

With both switches off (the default) the process connects to nothing and only answers /healthz.
Database: PG* environment, role zen_call_export (created by 054 without a password: an administrator sets one
when switching exports on). It can only call the claim/done functions of 054/055.

Environment:
  CALL_EXPORT_CDR_SOCKET       on|off (off)        CALL_EXPORT_CDR_ALLOW        host:port[,host:port...] ("")
  CALL_EXPORT_CSAT_WEBHOOK     on|off (off)        CALL_EXPORT_WEBHOOK_ALLOW    URL prefixes, comma-separated ("")
  CALL_EXPORT_WEBHOOK_SECRET   HMAC-SHA256 key for X-ZenConnect-Signature (optional; from .env only)
  CALL_EXPORT_INTERVAL_S       seconds between rounds (2)   HEALTH_PORT (8109, on 127.0.0.1)
No call data in log lines (ids and counts only).
"""
import hashlib
import hmac
import http.client
import json
import logging
import os
import socket
import ssl
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import threecx_cdr

log = logging.getLogger("call-export")
ENV = os.environ.get
STATE = {"db": False, "cdr_sent": 0, "csat_sent": 0, "errors": 0}


def switch(name):
    return (ENV(name) or "off").strip().lower() in ("on", "true", "1", "yes")


def allow_list(name):
    return [x.strip() for x in (ENV(name) or "").split(",") if x.strip()]


class NotAllowed(Exception):
    pass


# ----------------------------------------------------------------------------- CDR active socket
class ActiveSocket:
    """One TCP connection per collector, opened on first use and kept open; a failed write closes it (the line is
    retried later from the outbox). Only collectors on the allow-list are contacted."""

    def __init__(self, allow, timeout=5.0, idle_s=60.0):
        self.allow = {a.lower() for a in allow}
        self.timeout, self.idle_s = timeout, idle_s
        self.conns = {}   # (host, port) -> (socket, last use)

    def allowed(self, host, port):
        return f"{str(host).lower()}:{int(port)}" in self.allow

    def send(self, host, port, line):
        if not self.allowed(host, port):
            raise NotAllowed("collector not on CALL_EXPORT_CDR_ALLOW")
        key = (str(host), int(port))
        s = self.conns.get(key, (None, 0))[0]
        if s is not None and not self._alive(s):
            self.close(key, s)  # the collector closed the connection: reconnect rather than write into it
            s = None
        try:
            if s is None:
                s = socket.create_connection(key, timeout=self.timeout)
            s.sendall(line.encode("utf-8"))
            self.conns[key] = (s, time.monotonic())
        except OSError:
            self.close(key, s)
            raise

    @staticmethod
    def _alive(s):
        try:
            s.setblocking(False)
            try:
                return s.recv(1, socket.MSG_PEEK) != b""
            except BlockingIOError:
                return True
            finally:
                s.settimeout(5.0)
        except OSError:
            return False

    def close(self, key, s=None):
        s = s or self.conns.get(key, (None, 0))[0]
        self.conns.pop(key, None)
        if s is not None:
            try:
                s.close()
            except OSError:
                pass

    def close_all(self):
        for key in list(self.conns):
            self.close(key)

    def tidy(self):
        for key, (_, last) in list(self.conns.items()):
            if time.monotonic() - last > self.idle_s:
                self.close(key)


# ----------------------------------------------------------------------------- CSAT webhook
class Webhook:
    def __init__(self, allow, secret=None, timeout=10.0):
        self.allow, self.secret, self.timeout = allow, secret, timeout

    def allowed(self, url):
        return any(url.startswith(p) for p in self.allow)

    def post(self, url, doc):
        """POST the document; returns the HTTP status. No redirects are followed."""
        if not self.allowed(url):
            raise NotAllowed("URL not on CALL_EXPORT_WEBHOOK_ALLOW")
        p = urllib.parse.urlsplit(url)
        if p.scheme not in ("http", "https") or not p.hostname or p.username or p.password:
            raise NotAllowed("bad URL")
        body = json.dumps(doc, separators=(",", ":"), sort_keys=True).encode()
        headers = {"Content-Type": "application/json", "User-Agent": "ZenConnect-call-export/1",
                   "X-ZenConnect-Event": "csat.response", "Idempotency-Key": str(doc.get("id", ""))}
        if self.secret:
            headers["X-ZenConnect-Signature"] = "sha256=" + hmac.new(self.secret.encode(), body, hashlib.sha256).hexdigest()
        if p.scheme == "https":
            conn = http.client.HTTPSConnection(p.hostname, p.port or 443, timeout=self.timeout, context=ssl.create_default_context())
        else:
            conn = http.client.HTTPConnection(p.hostname, p.port or 80, timeout=self.timeout)
        try:
            conn.request("POST", (p.path or "/") + (f"?{p.query}" if p.query else ""), body=body, headers=headers)
            r = conn.getresponse()
            r.read(4096)
            return r.status
        finally:
            conn.close()


# ----------------------------------------------------------------------------- database
class Db:
    def __init__(self, conninfo=None):
        self.conninfo = conninfo or (
            f"host={ENV('PGHOST', '127.0.0.1')} port={ENV('PGPORT', '5432')} dbname={ENV('PGDATABASE', 'zenconnect')} "
            f"user={ENV('PGUSER', 'zen_call_export')} password={ENV('PGPASSWORD', '')} connect_timeout=5")
        self.conn = None

    def _cur(self):
        import psycopg
        if self.conn is None or self.conn.closed:
            self.conn = psycopg.connect(self.conninfo, autocommit=True)
        return self.conn.cursor()

    def rows(self, sql, args=()):
        try:
            with self._cur() as cur:
                cur.execute(sql, args)
                cols = [d.name for d in cur.description] if cur.description else []
                return [dict(zip(cols, r)) for r in cur.fetchall()] if cols else []
        except Exception:
            if self.conn is not None:
                self.conn.close()
            self.conn = None
            raise

    def cdr_claim(self, n=100):
        return self.rows("SELECT * FROM cdr_export_claim(%s)", (n,))

    def cdr_done(self, oid, sent, error=None):
        self.rows("SELECT cdr_export_done(%s, %s, %s)", (oid, sent, error))

    def csat_claim(self, n=20):
        return self.rows("SELECT * FROM csat_webhook_claim(%s)", (n,))

    def csat_done(self, oid, ok, status=None, error=None):
        self.rows("SELECT csat_webhook_done(%s, %s, %s, %s)", (oid, ok, status, error))

    def tidy(self):
        return self.rows("SELECT cdr_export_tidy() AS n")


# ----------------------------------------------------------------------------- one round
def cdr_round(db, sock):
    """Claim due calls, write one line each. Returns (sent, failed)."""
    sent = failed = 0
    for r in db.cdr_claim():
        st = r["settings"] if isinstance(r["settings"], dict) else json.loads(r["settings"])
        facts = r["facts"] if isinstance(r["facts"], dict) else json.loads(r["facts"])
        try:
            line = threecx_cdr.format_line(facts, st)
            sock.send(st["host"], st["port"], line)
        except NotAllowed as ex:
            db.cdr_done(r["outbox_id"], False, str(ex))
            failed += 1
            continue
        except Exception as ex:  # noqa: BLE001
            db.cdr_done(r["outbox_id"], False, f"{type(ex).__name__}")
            failed += 1
            continue
        db.cdr_done(r["outbox_id"], True, None)
        sent += 1
    if sent or failed:
        log.info("cdr export: %d sent, %d failed", sent, failed)
    return sent, failed


def csat_round(db, hook):
    sent = failed = 0
    for r in db.csat_claim():
        doc = r["doc"] if isinstance(r["doc"], dict) else json.loads(r["doc"])
        try:
            status = hook.post(r["url"], doc)
        except NotAllowed as ex:
            db.csat_done(r["outbox_id"], False, None, str(ex))
            failed += 1
            continue
        except Exception as ex:  # noqa: BLE001
            db.csat_done(r["outbox_id"], False, None, type(ex).__name__)
            failed += 1
            continue
        ok = 200 <= status < 300
        db.csat_done(r["outbox_id"], ok, status, None if ok else f"HTTP {status}")
        sent += ok
        failed += not ok
    if sent or failed:
        log.info("csat webhook: %d delivered, %d failed", sent, failed)
    return sent, failed


class Health(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path in ("/healthz", "/readyz"):
            body = json.dumps({"ok": True, **STATE}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()

    def log_message(self, *a):
        pass


def main():
    logging.basicConfig(level=ENV("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")
    srv = ThreadingHTTPServer(("127.0.0.1", int(ENV("HEALTH_PORT", "8109"))), Health)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    cdr_on, csat_on = switch("CALL_EXPORT_CDR_SOCKET"), switch("CALL_EXPORT_CSAT_WEBHOOK")
    if not cdr_on and not csat_on:
        log.info("call-export: all exports are off (CALL_EXPORT_CDR_SOCKET, CALL_EXPORT_CSAT_WEBHOOK); idle")
        while True:
            time.sleep(3600)
    sock = ActiveSocket(allow_list("CALL_EXPORT_CDR_ALLOW"))
    hook = Webhook(allow_list("CALL_EXPORT_WEBHOOK_ALLOW"), ENV("CALL_EXPORT_WEBHOOK_SECRET") or None)
    log.info("call-export: cdr socket %s (%d collectors allowed), csat webhook %s (%d prefixes allowed)",
             "on" if cdr_on else "off", len(sock.allow), "on" if csat_on else "off", len(hook.allow))
    db = Db()
    interval = float(ENV("CALL_EXPORT_INTERVAL_S", "2"))
    last_tidy = 0.0
    while True:
        try:
            if cdr_on:
                s, f = cdr_round(db, sock)
                STATE["cdr_sent"] += s
                sock.tidy()
            if csat_on:
                s, f = csat_round(db, hook)
                STATE["csat_sent"] += s
            if time.monotonic() - last_tidy > 3600:
                last_tidy = time.monotonic()
                db.tidy()
            STATE["db"] = True
        except Exception as ex:  # noqa: BLE001
            STATE["db"] = False
            STATE["errors"] += 1
            log.warning("call-export round failed: %s", type(ex).__name__)
        time.sleep(interval)


if __name__ == "__main__":
    main()
