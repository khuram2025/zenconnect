#!/usr/bin/env python3
"""Console load test: how many open consoles this machine serves before pages get slow or live updates lag.

Each level opens N consoles. A console keeps its live connection (server-sent events) open and asks for one
page of data every EVERY seconds, as the live view, the wallboard, the call list and the start page do. With
--calls, echo calls run at the same time (tests/load/calls.py), so that the consoles have changes to show.
A level passes when every connection stayed up and brought the first view (with calls also live events), no
request failed, 95% of the requests were answered within a second and 95% of the live events reached the
consoles within a second. test_console.py checks this client itself, without a system.

ONLY for a test system without real users: it refuses to start unless LOAD_TEST_ISOLATED=yes is set. The
consoles share one sign-in, because sign-ins are limited per minute; the report gives the session memory of a
sign-in separately. The figures belong to the machine they were measured on, and the consoles run on it too.

  LOAD_TEST_ISOLATED=yes python3 tests/load/console.py --levels 50,200 --calls 20
"""
import argparse
import asyncio
import json
import math
import os
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from calls import COMPOSE, DC, HERE, Sampler, machine, read_env, sh, sql

HOST, PORT = "127.0.0.1", 8090
ADMIN = "admin@zenconnect.local"
LOGINS = COMPOSE / "secrets/web-admin-logins.txt"


def sign_in():
    """A session cookie of the platform administrator; the password stays in this process."""
    words = [line.split() for line in LOGINS.read_text().splitlines()]
    pw = next((w[w.index(ADMIN) + 1] for w in words if ADMIN in w[:-1]), None)
    if not pw:
        sys.exit(f"no login for {ADMIN} in {LOGINS}")
    req = urllib.request.Request(f"http://{HOST}:{PORT}/api/v1/auth/login", json.dumps({"email": ADMIN, "password": pw}).encode(),
                                 {"Content-Type": "application/json", "X-Requested-With": "zenconnect"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return "; ".join(c.split(";", 1)[0] for c in r.headers.get_all("Set-Cookie") or [])
    except urllib.error.HTTPError as e:
        sys.exit(f"sign-in failed: {e.code}")


class Consoles:
    def __init__(self, cookie, tenant, every):
        self.head = f"Host: {HOST}\r\nCookie: {cookie}\r\nX-Requested-With: zenconnect\r\n"
        t = f"/api/v1/tenants/{tenant}"
        self.pages = ["/api/v1/auth/me", f"{t}/live/snapshot", f"{t}/wallboard/board?view=all", f"{t}/cdrs?limit=25", f"{t}/overview"]
        self.every = every
        self.waits, self.lags, self.errors = [], [], {}
        self.streams = self.events = self.updated = 0  # updated: consoles that got at least one live event
        self.first = []

    def error(self, what):
        self.errors[what] = self.errors.get(what, 0) + 1

    async def get(self, path, rd, wr):
        wr.write(f"GET {path} HTTP/1.1\r\n{self.head}\r\n".encode())
        await wr.drain()
        head = (await asyncio.wait_for(rd.readuntil(b"\r\n\r\n"), 20)).decode()
        return int(head.split(" ", 2)[1]), head.lower()

    async def chunks(self, rd):
        while True:
            header = await rd.readline()
            if not header.endswith(b"\r\n"):
                raise ValueError("missing chunk size")
            n = int(header.split(b";", 1)[0].strip(), 16)
            if not n:
                while await rd.readuntil(b"\r\n") != b"\r\n":
                    pass  # optional trailers
                return
            data = await rd.readexactly(n)
            if await rd.readexactly(2) != b"\r\n":
                raise ValueError("incomplete chunk")
            yield data

    async def body(self, rd, head):
        if "transfer-encoding: chunked" in head:
            async for _ in self.chunks(rd):
                pass
            return
        m = re.search(r"content-length: (\d+)", head)
        if not m:
            raise ValueError("no length on persistent connection")
        await rd.readexactly(int(m.group(1)))

    async def lines(self, rd, head):
        # HTTP chunk boundaries need not match event-stream lines.
        if "transfer-encoding: chunked" not in head:
            while line := await rd.readline():
                yield line
            return
        pending = b""
        async for chunk in self.chunks(rd):
            *lines, pending = (pending + chunk).split(b"\n")
            for line in lines:
                yield line + b"\n"

    async def live(self, end):
        """The live connection: open until the end, every event timed from when it was made."""
        up = False
        wr = None
        try:
            t0 = time.monotonic()
            rd, wr = await asyncio.open_connection(HOST, PORT, limit=1 << 22)
            code, head = await self.get(self.live_path, rd, wr)
            if code != 200:
                return self.error(f"live connection answered {code}")
            up, seen, snapshot, updated = True, False, False, False
            lines = self.lines(rd, head)
            self.streams += 1
            while (left := end - time.monotonic()) > 0:
                try:
                    line = await asyncio.wait_for(lines.__anext__(), left)
                except StopAsyncIteration:
                    return self.error("live connection closed early")
                except asyncio.TimeoutError:
                    break
                if line.startswith(b"event:"):
                    snapshot = line[6:].strip() == b"snapshot"
                elif not line.strip():
                    snapshot = False
                elif not seen and snapshot and line.startswith(b"data: "):
                    seen = True
                    self.first.append(time.monotonic() - t0)
                elif seen and not snapshot and line.startswith(b"data: ") and (m := re.search(rb'"time":"([^"]+)"', line)):
                    self.events += 1
                    self.updated += not updated
                    updated = True
                    made = datetime.fromisoformat(m.group(1).decode().replace("Z", "+00:00")).timestamp()
                    self.lags.append(time.time() - made)
            if not seen:
                self.error("missing first view")
        except (OSError, asyncio.TimeoutError, asyncio.IncompleteReadError, ValueError) as e:
            self.error(f"live connection {'lost' if up else 'refused'}: {type(e).__name__}")
        finally:
            if wr:
                wr.close()

    async def browse(self, i, start, end):
        """One request every EVERY seconds on a kept-open connection, spread evenly over the consoles."""
        rd = wr = None
        k = i
        while start < end:
            await asyncio.sleep(max(0, start - time.monotonic()))
            path = self.pages[k % len(self.pages)]
            try:
                t0 = time.monotonic()
                if not wr:
                    rd, wr = await asyncio.open_connection(HOST, PORT, limit=1 << 22)
                code, head = await self.get(path, rd, wr)
                await asyncio.wait_for(self.body(rd, head), 20)
                self.waits.append(time.monotonic() - t0)
                if code != 200:
                    self.error(f"{path.split('?')[0].rsplit('/', 1)[1]} answered {code}")
            except (OSError, asyncio.TimeoutError, asyncio.IncompleteReadError, ValueError) as e:
                self.error(f"request: {type(e).__name__}")
                if wr:
                    wr.close()
                rd = wr = None
            k += 1
            start += self.every
        if wr:
            wr.close()

    async def run(self, n, hold, live_path):
        self.live_path = live_path
        ramp = max(2.0, n / 100)  # a hundred consoles a second, as after a restart
        t0 = time.monotonic()
        end = t0 + ramp + hold

        async def one(i):
            await asyncio.sleep(ramp * i / n)
            await asyncio.gather(self.live(end), self.browse(i, time.monotonic() + self.every * (i % 97) / 97, end))

        await asyncio.gather(*(one(i) for i in range(n)))


class Connections(threading.Thread):
    """The most database connections in use at once, for all services and for the console."""

    def __init__(self):
        super().__init__(daemon=True)
        self.stop_ev = threading.Event()
        self.peak = 0

    def run(self):
        while not self.stop_ev.wait(3):
            self.peak = max(self.peak, int(sql("SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend'")))


def p95(v):
    # Nearest rank, so a pass really covers at least 95 percent of the samples.
    return math.ceil(1000 * sorted(v)[math.ceil(0.95 * len(v)) - 1]) if v else 0


def session_bytes():
    """Memory one sign-in takes in the session store (its size only; nothing in it is read)."""
    out = sh(*DC, "exec", "-T", "valkey", "sh", "-c", """
      export REDISCLI_AUTH="${VALKEY_PASSWORD:-}"
      k=$(valkey-cli --scan --pattern 'zc:sess:*' | head -1); [ -n "$k" ] && valkey-cli memory usage "$k" """)
    m = re.search(r"\d+", out)
    return int(m.group()) if m else None


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--levels", default="50,200")
    p.add_argument("--hold", type=int, default=20)
    p.add_argument("--every", type=float, default=10, help="seconds between two requests of a console")
    p.add_argument("--calls", type=int, default=0, help="echo calls to run at the same time")
    p.add_argument("--keep-going", action="store_true", help="go on after a level that failed")
    p.add_argument("--out", default="")
    a = p.parse_args()
    if os.environ.get("LOAD_TEST_ISOLATED") != "yes":
        sys.exit("refused: this loads the console heavily. On a test system without real users set LOAD_TEST_ISOLATED=yes")
    levels = [int(x) for x in a.levels.split(",")]
    if min(levels) <= 0 or a.hold <= 0 or not math.isfinite(a.every) or a.every <= 0 or a.calls < 0:
        p.error("expected positive levels, hold and request interval, and nonnegative calls")
    import resource  # required to run the appliance test, not to test the client
    files = resource.getrlimit(resource.RLIMIT_NOFILE)
    want = min(files[1], 3 * max(levels) + 200)
    resource.setrlimit(resource.RLIMIT_NOFILE, (max(files[0], want), files[1]))
    work = Path(a.out or f"/tmp/zc-load-console-{int(time.time())}")
    work.mkdir(parents=True, exist_ok=True)
    tenant = sql("SELECT id FROM tenants WHERE sip_domain = 'acme.local'")
    cookie = sign_in()
    rep = {"format": "zenconnect-load-console/v1", "at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "machine": machine(),
           "consoles_on_same_machine": True, "seconds_between_requests": a.every, "session_bytes": session_bytes(),
           "database_connections_allowed": int(sql("SHOW max_connections")), "levels": []}
    for n in levels:
        calls = None
        if a.calls:
            calls = subprocess.Popen([sys.executable, str(HERE / "calls.py"), "--pattern", "echo", "--levels", str(a.calls), "--rate", "5",
                                      "--hold", str(max(5, a.hold - a.calls // 5)), "--out", str(work / f"calls-{n}")],
                                     stdout=open(work / f"calls-{n}.log", "w"), stderr=subprocess.STDOUT)
        c, s, d = Consoles(cookie, tenant, a.every), Sampler(), Connections()
        s.start()
        d.start()
        asyncio.run(c.run(n, a.hold, f"/api/v1/tenants/{tenant}/live/stream"))
        s.stop_ev.set()
        d.stop_ev.set()
        s.join(10)
        d.join(10)
        r = {"consoles": n, "calls": a.calls, "connected": c.streams, "requests": len(c.waits), "answer_p95_ms": p95(c.waits),
             "first_view_p95_ms": p95(c.first), "live_events": c.events, "consoles_with_events": c.updated, "live_delay_p95_ms": p95(c.lags), "errors": c.errors,
             "database_connections": d.peak, **s.result()}
        if calls:
            r["calls_passed"] = calls.wait(120) == 0
        r["passed"] = (not c.errors and c.streams == len(c.first) == n and r["requests"] > 0
                       and r["answer_p95_ms"] <= 1000 and r["live_delay_p95_ms"] <= 1000
                       and (not calls or (r["calls_passed"] and c.updated == n)))
        rep["levels"].append(r)
        (work / "report.json").write_text(json.dumps(rep, indent=1))
        print(f"{'PASS' if r['passed'] else 'FAIL'} {n:5d} consoles: connected {c.streams}, {r['requests']} requests, answer p95 {r['answer_p95_ms']} ms, "
              f"first view p95 {r['first_view_p95_ms']} ms, {c.events} live events at {c.updated} consoles, delay p95 {r['live_delay_p95_ms']} ms, "
              f"database connections {d.peak} of {rep['database_connections_allowed']}, machine {r['host_cpu_pct']}% busy, "
              f"web-admin {r['cpu_cores'].get('web-admin')} cores {r['memory_mb'].get('web-admin')} MB"
              + (f", calls {'passed' if r['calls_passed'] else 'FAILED'}" if calls else "") + (f", errors {c.errors}" if c.errors else ""), flush=True)
        if not r["passed"] and not a.keep_going:
            break
    good = [r["consoles"] for r in rep["levels"] if r["passed"]]
    print(f"highest level that passed on this machine ({rep['machine']['cores']} cores, {rep['machine']['memory_gb']} GB): "
          f"{max(good) if good else 'none'}; one sign-in takes {rep['session_bytes']} bytes of session memory; report: {work}/report.json")
    return 0 if good else 1


if __name__ == "__main__":
    sys.exit(main())
