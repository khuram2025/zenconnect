"""Bounded, read-only SIP health checks. No credentials, REGISTER or calls."""
import asyncio
import ipaddress
import logging
import re
import socket
import subprocess
import time
from pathlib import Path

LOG = logging.getLogger("trunk-monitor")
INTERVAL = 30
SLOW_MS = 500


def bound_interface(source, peer):
    """Check the local address and its route before sending anything on a carrier circuit."""
    if not source:
        return None, None, None
    source = str(ipaddress.ip_address(source))
    peer = str(ipaddress.ip_address(peer))
    def ip(*args):
        return subprocess.run(["ip", *args], capture_output=True, text=True, timeout=2, check=True).stdout
    rows = ip("-o", "addr", "show").splitlines()
    name = next((r.split()[1].split("@")[0] for r in rows
                 if len(r.split()) >= 4 and r.split()[3].split("/")[0] == source), None)
    if not name or not re.fullmatch(r"[\w.:+-]{1,32}", name):
        return None, None, "Carrier IP is missing from the server"
    path = Path("/sys/class/net") / name
    try:
        link = (path / "carrier").read_text().strip() == "1"
    except OSError:
        link = False if (path / "operstate").read_text().strip() == "down" else None
    if link is False:
        return name, False, "No physical link on " + name + ". Check the carrier cable and switch port."
    try:
        route = ip("route", "get", peer, "from", source).split()
    except subprocess.CalledProcessError:
        return name, link, "Carrier route is unavailable"
    if "dev" not in route or route[route.index("dev") + 1] != name:
        return name, link, "Carrier route does not use " + name
    return name, link, None


def classify(error, code, rtt, registration, previous):
    if error:
        return "down", error
    if registration in ("failed", "down"):
        return "down", "SIP registration failed"
    if code is None:
        if registration == "up":
            return "degraded", "Registered, but no valid OPTIONS reply"
        if previous and previous.get("miss"):
            return "down", "No valid SIP reply on consecutive checks"
        return "degraded", "No valid OPTIONS reply. Retrying next interval."
    if not 200 <= code < 300:
        return "degraded", f"Carrier replied SIP {code} to OPTIONS"
    if registration and registration != "up":
        return "unknown", "Carrier answered. Registration is not confirmed."
    if rtt is None:
        return "unknown", "No response time available"
    if rtt >= SLOW_MS:
        return "degraded", "Slow SIP response (500 ms or more)"
    if previous and previous.get("miss"):
        return "degraded", "Carrier answered after a missed check"
    return "up", "Carrier answered SIP OPTIONS"


class Monitor:
    def __init__(self, ctl, probe):
        self.ctl, self.probe = ctl, probe
        self.last = {}
        self.pool = asyncio.Semaphore(6)

    async def check(self, key, tr):
        c = self.ctl
        if not tr.get("enabled") or c.trunks().get(key) != tr:
            return
        source = tr.get("local_bind")
        name = link = error = code = rtt = reg = None
        needs_reg = tr.get("auth_mode") == "register" and tr.get("register")
        if needs_reg:
            reg = "unknown"
        peers = tr.get("peer_addresses") or []
        target = tr.get("outbound_proxy") or tr["host"]
        transport = tr.get("transport") or "udp"
        port = (tr.get("outbound_proxy_port") if tr.get("outbound_proxy") and not source else tr.get("port")) or (5061 if transport == "tls" else 5060)
        previous = self.last.get(key)
        if previous and (previous["config"] != tr or time.monotonic() - previous["time"] > 75):
            previous = None
        try:
            if source and (tr.get("carrier") != "ready" or not peers):
                error = "Carrier interface or peer is not configured"
            elif source:
                name, link, error = await asyncio.to_thread(bound_interface, source, peers[0])
            if needs_reg and not error:
                gateway = tr.get("gateway") or "zt_" + key
                if gateway == "zt_" + key:
                    raw = await asyncio.wait_for(c.esl.api("sofia status gateway " + gateway), 3)
                    match = re.search(r"(?mi)^State\s+(\w+)", raw or "")
                    if match:
                        value = match.group(1).upper()
                        reg = ("up" if value == "REGED" else "registering" if value in
                               ("TRYING", "REGISTER", "REGISTRING", "REGISTERING") else "failed")
            if not error:
                if source:
                    addr, target = peers[0], tr["host"]
                else:
                    info = await asyncio.wait_for(asyncio.get_running_loop().getaddrinfo(
                        target, int(port), type=socket.SOCK_DGRAM if transport == "udp" else socket.SOCK_STREAM), 3)
                    addr = info[0][4][0]
                if c.trunks().get(key) != tr:
                    return
                rtt, reason = await asyncio.wait_for(asyncio.to_thread(
                    self.probe, target, int(port), transport, bool(tr.get("tls_verify", True)),
                    4.0, source, addr, getattr(c, "capture", None), key, True), 6)
                if rtt is not None and re.match(r"^[2-6]\d\d\b", reason or ""):
                    code = int(reason[:3])
                else:
                    rtt = None
            state, detail = classify(error, code, rtt, reg, previous)
        except socket.gaierror:
            state, detail = "down", "Carrier host could not be resolved"
        except Exception as exc:
            LOG.warning("Monitor unavailable for %s (%s)", key, type(exc).__name__)
            state, detail = "unknown", "Could not complete the monitoring check"
        if c.trunks().get(key) != tr:
            return
        tid = tr["tenant_id"]
        await asyncio.to_thread(c.trunk_events._run, """
          INSERT INTO trunk_samples(tenant_id,trunk_id,state,detail,interface,link,code,rtt_ms,registration)
          SELECT %s,%s,%s,%s,%s,%s,%s,%s,%s WHERE EXISTS
          (SELECT 1 FROM sip_trunks WHERE tenant_id=%s AND id=%s AND enabled)
        """, (tid,key,state,detail,name,link,code,rtt,reg,tid,key))
        self.last[key] = dict(state=state, miss=not error and code is None and state != "unknown",
                              config=tr, time=time.monotonic())
        if not previous or previous["state"] != state:
            kind = {"down":"down","up":"up","degraded":"options_timeout" if code is None else "check_run","unknown":"check_run"}[state]
            await c.trunk_event(tid, key, kind, detail, {"method":"OPTIONS", "monitor":True,
                                "state":state, "options_rtt_ms":rtt, "sip_code":code})

    async def run(self):
        async def one(key, tr):
            async with self.pool:
                try:
                    await self.check(key, tr)
                except Exception as exc:
                    LOG.warning("Could not save monitor sample for %s (%s)", key, type(exc).__name__)
        while True:
            started = time.monotonic()
            trunks = {k:t for k,t in self.ctl.trunks().items() if t.get("enabled") and re.fullmatch(r"[a-f0-9-]{36}", k)}
            self.last = {k:v for k,v in self.last.items() if k in trunks}
            await asyncio.gather(*(one(k,t) for k,t in trunks.items()))
            await asyncio.sleep(max(1, INTERVAL - (time.monotonic() - started)))
