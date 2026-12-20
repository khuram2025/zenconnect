"""Loopback receivers for the call-export phase test: an Active Socket collector (TCP, one CDR line per
call) and a webhook receiver (HTTP POST). Each line or body is appended to a file. 127.0.0.1 only.

    export_sink.py tcp  <port> <file>
    export_sink.py http <port> <file>
"""
import socketserver
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

kind, port, out = sys.argv[1], int(sys.argv[2]), sys.argv[3]


def save(text):
    with open(out, "a", encoding="utf-8") as f:
        f.write(text.rstrip("\r\n") + "\n")


class Lines(socketserver.StreamRequestHandler):
    def handle(self):
        for raw in self.rfile:
            save(raw.decode("utf-8", errors="replace"))


class Hook(BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802
        body = self.rfile.read(int(self.headers.get("Content-Length", 0))).decode("utf-8", errors="replace")
        save(body.replace("\n", " "))
        self.send_response(200)
        self.end_headers()

    def log_message(self, *a):
        pass


if kind == "tcp":
    socketserver.ThreadingTCPServer.allow_reuse_address = True
    socketserver.ThreadingTCPServer(("127.0.0.1", port), Lines).serve_forever()
else:
    ThreadingHTTPServer(("127.0.0.1", port), Hook).serve_forever()
