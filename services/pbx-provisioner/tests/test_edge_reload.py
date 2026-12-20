"""kamailio_reload retries when Kamailio refuses a reload that comes too soon after the previous one."""
import http.server
import json
import os
import sys
import threading
import types
import unittest
import urllib.error

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
for name in ("nats", "nats.js", "nats.js.api", "nats.js.errors", "psycopg"):
    sys.modules.setdefault(name, types.ModuleType(name))
for attr in ("AckPolicy", "ConsumerConfig", "DeliverPolicy", "StorageType", "StreamConfig"):
    setattr(sys.modules["nats.js.api"], attr, object)
sys.modules["nats.js.errors"].NotFoundError = Exception
os.environ.setdefault("SIP_IP", "10.20.0.10")
import pbx_provisioner as pp  # noqa: E402


class FakeKamailio(http.server.BaseHTTPRequestHandler):
    busy = 0     # answers left with 500 "ongoing reload"
    calls = 0

    def do_POST(self):  # noqa: N802
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        cls = type(self)
        cls.calls += 1
        if cls.busy > 0:
            cls.busy -= 1
            self.send_response(500, "ongoing reload")
            self.end_headers()
            return
        body = json.dumps({"jsonrpc": "2.0", "result": None, "id": 1}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


class EdgeReloadTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = http.server.HTTPServer(("127.0.0.1", 0), FakeKamailio)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        pp.KAM_RPC = f"http://127.0.0.1:{cls.srv.server_port}/RPC"

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def setUp(self):
        FakeKamailio.calls = 0

    def test_retries_while_a_reload_is_ongoing(self):
        FakeKamailio.busy = 2
        pp.kamailio_reload(pause=0.01)
        self.assertEqual(FakeKamailio.calls, 3)

    def test_gives_up_after_the_last_try(self):
        FakeKamailio.busy = 5
        with self.assertRaises(urllib.error.HTTPError):
            pp.kamailio_reload(tries=3, pause=0.01)
        self.assertEqual(FakeKamailio.calls, 3)
        FakeKamailio.busy = 0


if __name__ == "__main__":
    unittest.main()
