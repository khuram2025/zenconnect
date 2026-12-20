"""call-export senders against servers on 127.0.0.1 only: a TCP collector (Active Socket) and an HTTP webhook.
The database is a fake with the 054/055 claim/done contract. No external network."""
import hashlib
import hmac
import json
import socket
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import call_export as ce

FX = json.loads((Path(__file__).parent / "fixtures" / "cdr_facts.json").read_text())


class Collector:
    """Loopback TCP server that keeps every line it receives; close_after closes each connection after N lines."""

    def __init__(self, close_after=None):
        self.srv = socket.create_server(("127.0.0.1", 0))
        self.port = self.srv.getsockname()[1]
        self.lines, self.conns = [], 0
        self.close_after = close_after
        self.stop = False
        threading.Thread(target=self.run, daemon=True).start()

    def run(self):
        self.srv.settimeout(0.2)
        while not self.stop:
            try:
                c, _ = self.srv.accept()
            except socket.timeout:
                continue
            except OSError:  # closed
                return
            self.conns += 1
            threading.Thread(target=self.read, args=(c,), daemon=True).start()

    def read(self, c):
        buf, n = b"", 0
        with c:
            c.settimeout(2)
            while True:
                try:
                    d = c.recv(65536)
                except OSError:
                    return
                if not d:
                    return
                buf += d
                while b"\r\n" in buf:
                    line, buf = buf.split(b"\r\n", 1)
                    self.lines.append(line.decode())
                    n += 1
                    if self.close_after and n >= self.close_after:
                        return

    def wait(self, n, timeout=3):
        end = time.time() + timeout
        while len(self.lines) < n and time.time() < end:
            time.sleep(0.02)
        return self.lines

    def close(self):
        self.stop = True
        self.srv.close()


class Hook(BaseHTTPRequestHandler):
    got = []
    status = 204

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        Hook.got.append((self.path, dict(self.headers), body))
        if Hook.status == 302:
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1:9/elsewhere")
            self.end_headers()
            return
        self.send_response(Hook.status)
        self.end_headers()

    def log_message(self, *a):
        pass


class FakeDb:
    def __init__(self, cdr=(), csat=()):
        self.cdr, self.csat = list(cdr), list(csat)
        self.cdr_results, self.csat_results = {}, {}

    def cdr_claim(self, n=100):
        out, self.cdr = self.cdr, []
        return out

    def cdr_done(self, oid, sent, error=None):
        self.cdr_results[oid] = (sent, error)

    def csat_claim(self, n=20):
        out, self.csat = self.csat, []
        return out

    def csat_done(self, oid, ok, status=None, error=None):
        self.csat_results[oid] = (ok, status, error)


def cdr_rows(port, host="127.0.0.1"):
    st = {**FX["settings"], "host": host, "port": port}
    return [{"outbox_id": i + 1, "tenant_id": "t", "cdr_id": c["facts"]["cdr_id"], "attempts": 1, "settings": st, "facts": c["facts"]}
            for i, c in enumerate(FX["cases"])]


class ActiveSocketTests(unittest.TestCase):
    def test_lines_reach_the_collector_over_one_connection(self):
        col = Collector()
        try:
            db = FakeDb(cdr=cdr_rows(col.port))
            sock = ce.ActiveSocket([f"127.0.0.1:{col.port}"])
            sent, failed = ce.cdr_round(db, sock)
            sock.close_all()
            self.assertEqual((sent, failed), (5, 0))
            self.assertEqual(col.wait(5), [c["line"] for c in FX["cases"]])
            self.assertEqual(col.conns, 1)
            self.assertTrue(all(v == (True, None) for v in db.cdr_results.values()))
        finally:
            col.close()

    def test_collector_not_on_the_allow_list_is_never_contacted(self):
        col = Collector()
        try:
            db = FakeDb(cdr=cdr_rows(col.port))
            sent, failed = ce.cdr_round(db, ce.ActiveSocket([]))
            self.assertEqual((sent, failed), (0, 5))
            time.sleep(0.3)
            self.assertEqual(col.conns, 0)
            self.assertEqual(db.cdr_results[1], (False, "collector not on CALL_EXPORT_CDR_ALLOW"))
        finally:
            col.close()

    def test_collector_down_marks_failed_for_retry(self):
        s = socket.create_server(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()  # nothing listens there now
        db = FakeDb(cdr=cdr_rows(port)[:1])
        self.assertEqual(ce.cdr_round(db, ce.ActiveSocket([f"127.0.0.1:{port}"])), (0, 1))
        self.assertEqual(db.cdr_results[1], (False, "ConnectionRefusedError"))

    def test_reconnects_after_the_collector_closed_the_connection(self):
        col = Collector(close_after=1)
        try:
            sock = ce.ActiveSocket([f"127.0.0.1:{col.port}"])
            rows = cdr_rows(col.port)
            for r in rows[:3]:
                ce.cdr_round(FakeDb(cdr=[r]), sock)
                col.wait(len(col.lines) + 1)
                time.sleep(0.1)
            sock.close_all()
            self.assertEqual(col.lines, [c["line"] for c in FX["cases"][:3]])
            self.assertEqual(col.conns, 3)
        finally:
            col.close()


class WebhookTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = ThreadingHTTPServer(("127.0.0.1", 0), Hook)
        cls.url = f"http://127.0.0.1:{cls.srv.server_address[1]}/csat"
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def setUp(self):
        Hook.got.clear()
        Hook.status = 204

    DOC = {"schema": "zenconnect.csat/v1", "id": "00000000-0000-4000-8000-000000000001", "campaign_slug": "post-call-csat",
           "status": "completed", "answers": [{"tag": "rating", "value": "4"}, {"tag": "solved", "value": "1"}]}

    def test_posts_signed_json(self):
        db = FakeDb(csat=[{"outbox_id": 9, "tenant_id": "t", "url": self.url, "attempts": 1, "doc": self.DOC}])
        self.assertEqual(ce.csat_round(db, ce.Webhook([self.url], secret="s3cret")), (1, 0))
        path, headers, body = Hook.got[0]
        self.assertEqual(path, "/csat")
        self.assertEqual(json.loads(body), self.DOC)
        self.assertEqual(headers["X-ZenConnect-Signature"], "sha256=" + hmac.new(b"s3cret", body, hashlib.sha256).hexdigest())
        self.assertEqual(headers["Idempotency-Key"], self.DOC["id"])
        self.assertEqual(db.csat_results[9], (True, 204, None))

    def test_not_allowed_url_is_not_contacted(self):
        db = FakeDb(csat=[{"outbox_id": 9, "tenant_id": "t", "url": self.url, "attempts": 1, "doc": self.DOC}])
        self.assertEqual(ce.csat_round(db, ce.Webhook(["http://127.0.0.1:1/other"])), (0, 1))
        self.assertEqual(Hook.got, [])
        self.assertEqual(db.csat_results[9][0], False)

    def test_error_and_redirect_are_failures(self):
        for status in (500, 302):
            Hook.status = status
            db = FakeDb(csat=[{"outbox_id": 9, "tenant_id": "t", "url": self.url, "attempts": 1, "doc": self.DOC}])
            self.assertEqual(ce.csat_round(db, ce.Webhook([self.url])), (0, 1))
            self.assertEqual(db.csat_results[9], (False, status, f"HTTP {status}"))
        self.assertEqual(len(Hook.got), 2)  # the redirect target was never called


class Switches(unittest.TestCase):
    def test_off_by_default(self):
        import os
        for k in ("CALL_EXPORT_CDR_SOCKET", "CALL_EXPORT_CSAT_WEBHOOK"):
            os.environ.pop(k, None)
            self.assertFalse(ce.switch(k))
        os.environ["CALL_EXPORT_CDR_SOCKET"] = "on"
        self.assertTrue(ce.switch("CALL_EXPORT_CDR_SOCKET"))
        os.environ.pop("CALL_EXPORT_CDR_SOCKET")
        self.assertEqual(ce.allow_list("CALL_EXPORT_CDR_ALLOW"), [])


if __name__ == "__main__":
    unittest.main()
