#!/usr/bin/env python3
"""Mock order system for the Northwind Demo company (build plan P0-04). Made-up data only.

Runs in the stock python image (compose service demo-orders). Reads the orders and customers that deploy/demo/northwind.py wrote to orders.json and answers:

  GET  /healthz                         ok
  GET  /api/orders/<id>                 one order
  GET  /api/orders?phone=+9715...       a customer's orders, newest first (also ?customer_id=)
  GET  /api/customers?phone=+9715...    the customer with their order ids
  GET  /lookup?phone=+9715...           caller lookup for the integrations webhook connector
                                        ({"matches": [...]}, its lookup_url)
  POST /tickets                         tickets from AI agents' create_ticket action (webhook ticket_url):
                                        answers {"id", "url"}; the same event id returns the same ticket
  GET  /tickets                         tickets created since start
  POST /events                          call events from the webhook connector: accepted and dropped

No authentication: it runs only on the compose network (profile "demo") and holds made-up data.
Stdlib only.
"""
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlparse

DATA = os.environ.get("ORDERS_FILE", "/data/orders.json")
BASE_URL = os.environ.get("ORDERS_PUBLIC_URL", "http://demo-orders:8080").rstrip("/")


def load():
    with open(DATA, encoding="utf-8") as f:
        d = json.load(f)
    orders = {o["id"]: o for o in d["orders"]}
    by_phone = {c["phone"]: c for c in d["customers"]}
    by_id = {c["id"]: c for c in d["customers"]}
    return d.get("company", "Northwind Demo"), orders, by_phone, by_id


COMPANY, ORDERS, BY_PHONE, BY_ID = load()
TICKETS: dict[str, dict] = {}
LOCK = threading.Lock()


def customer_orders(c):
    os_ = [ORDERS[i] for i in c["orders"] if i in ORDERS]
    return sorted(os_, key=lambda o: o["placed_at"], reverse=True)


class H(BaseHTTPRequestHandler):
    server_version = "northwind-orders/1"

    def log_message(self, fmt, *args):
        pass

    def reply(self, code, body):
        b = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        u = urlparse(self.path)
        qs = {k: v[0] for k, v in parse_qs(u.query).items()}
        path = u.path.rstrip("/")
        if path == "/healthz":
            return self.reply(200, {"ok": True, "orders": len(ORDERS), "customers": len(BY_ID)})
        if path.startswith("/api/orders/"):
            o = ORDERS.get(path.rsplit("/", 1)[1].upper())
            return self.reply(200, o) if o else self.reply(404, {"error": "order_not_found"})
        if path == "/api/orders":
            c = BY_PHONE.get(qs.get("phone", "")) or BY_ID.get(qs.get("customer_id", ""))
            return self.reply(200, {"items": customer_orders(c) if c else []})
        if path == "/api/customers":
            c = BY_PHONE.get(qs.get("phone", ""))
            return self.reply(200, c) if c else self.reply(404, {"error": "customer_not_found"})
        if path == "/lookup":
            c = BY_PHONE.get(qs.get("phone", ""))
            if not c:
                return self.reply(200, {"matches": []})
            last = customer_orders(c)[:1]
            note = f" - last order {last[0]['id']} ({last[0]['status'].replace('_', ' ')})" if last else ""
            return self.reply(200, {"matches": [{
                "id": c["id"], "type": "customer", "display_name": c["name"] + note,
                "company": COMPANY + (" Plus member" if c.get("tier") == "plus" else ""),
                "email": c["email"], "phone": c["phone"], "url": f"{BASE_URL}/api/customers?phone={quote(c['phone'])}"}]})
        if path == "/tickets":
            with LOCK:
                return self.reply(200, {"items": list(TICKETS.values())})
        return self.reply(404, {"error": "not_found"})

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            return self.reply(400, {"error": "bad_json"})
        path = urlparse(self.path).path.rstrip("/")
        if path == "/events":
            return self.reply(200, {"ok": True})
        if path == "/tickets":
            key = self.headers.get("Webhook-Id") or body.get("id") or str(len(TICKETS) + 1)
            with LOCK:
                t = TICKETS.get(key)
                if not t:
                    num = 50100 + len(TICKETS) + 1
                    t = {"id": f"NWT-{num}", "url": f"{BASE_URL}/tickets#NWT-{num}", "event_id": key,
                         "request": body.get("data", body)}
                    TICKETS[key] = t
            return self.reply(200, {"id": t["id"], "url": t["url"]})
        return self.reply(404, {"error": "not_found"})


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8080"))
    print(f"northwind orders: {len(ORDERS)} orders, {len(BY_ID)} customers on :{port}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", port), H).serve_forever()
