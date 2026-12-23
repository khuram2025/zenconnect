#!/usr/bin/env python3
"""Call load test: how many calls at once this machine carries before calls fail or sound bad.

Each level holds N calls with audio in both directions for at least HOLD seconds through the whole phone system
(Kamailio, RTPEngine, FreeSWITCH), then checks every call. A level passes when SIPp reports no failure, 95% of
the calls connected within a second, and there are exactly N call records, each with at least 97% of the audio
packets in both directions and a mean opinion score of 4 or better. test_calls_load.py checks this verdict itself,
without a system.

  --pattern ext    phone -> phone: two call legs each, the most work per call (default)
  --pattern echo   phone -> echo service 9196: one call leg each, like a caller in a menu or a queue
  --recorded       with ext: every call is recorded, as the test company does for extension 1003

It makes hundreds of calls and fills the processor: ONLY for a test system without real users. It refuses to
start unless LOAD_TEST_ISOLATED=yes is set, and when calls are up or somebody else called in the last hour.
The figures belong to the machine they were measured on; the report names it. The callers run on the same
machine, so its report also says how much processor they took themselves.

  LOAD_TEST_ISOLATED=yes python3 tests/load/calls.py --levels 20,50,100 --out /tmp/load
Needs: the running compose stack, SIPp 3.7+ (sipp in PATH), root or passwordless sudo for nothing else.
"""
import argparse
import csv
import json
import math
import os
import platform
import re
import socket
import statistics
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
COMPOSE = ROOT / "deploy/compose"
HERE = Path(__file__).resolve().parent
DC = ["docker", "compose", "-f", str(COMPOSE / "docker-compose.yml")]
DOMAIN = "acme.local"
CALLEE, RECORDED = "1004", "1003"
CALLER = "1000"
# parts whose processor and memory use the report lists
PARTS = ("freeswitch", "rtpengine", "kamailio", "pbx-control", "postgres", "nats", "acd", "web-admin")


def sh(*cmd, timeout=30, check=False):
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if check and r.returncode:
        raise RuntimeError(f"{' '.join(cmd[:4])}: {r.stderr.strip()[:300]}")
    return r.stdout


def fs(cmd):
    return sh(*DC, "exec", "-T", "freeswitch", "fs_cli", "-x", cmd)


def sql(q):
    env = read_env()
    return sh(*DC, "exec", "-T", "postgres", "psql", "-U", env["POSTGRES_USER"], "-d", env["POSTGRES_DB"], "-qtAX",
              "-c", q, check=True).strip()


def read_env():
    env = {}
    for line in (COMPOSE / ".env").read_text().splitlines():
        if "=" in line and not line.startswith("#"):
            k, v = line.split("=", 1)
            env[k] = v
    return env


def machine():
    cpu = "unknown"
    for line in Path("/proc/cpuinfo").read_text().splitlines():
        if line.startswith("model name"):
            cpu = line.split(":", 1)[1].strip()
            break
    mem = int(re.search(r"MemTotal:\s+(\d+)", Path("/proc/meminfo").read_text()).group(1)) / 1048576
    return {"processor": cpu, "cores": os.cpu_count(), "memory_gb": round(mem, 1), "kernel": platform.release()}


class Sampler(threading.Thread):
    """Processor and memory of each part (from its control group), plus calls and the busiest moment."""

    def __init__(self):
        super().__init__(daemon=True)
        self.stop_ev = threading.Event()
        self.groups = {}
        for p in PARTS:
            cid = sh(*DC, "ps", "-q", p).strip()
            if cid:
                pid = sh("docker", "inspect", "-f", "{{.State.Pid}}", cid).strip()
                self.groups[p] = {}
                for line in Path(f"/proc/{pid}/cgroup").read_text().splitlines():
                    _, ctl, rel = line.split(":", 2)
                    for c in ctl.split(",") if ctl else [""]:
                        self.groups[p][c] = Path("/sys/fs/cgroup") / c / rel.lstrip("/")
        self.cpu = {p: [] for p in self.groups}
        self.mem = {p: 0 for p in self.groups}
        self.total = []
        self.calls = 0
        self.ports = (0, 0)
        self.dropped = 0

    @staticmethod
    def usage(g):
        """(processor time in microseconds, memory in bytes) from control group version 1 or 2."""
        try:
            if "cpuacct" in g and (g["cpuacct"] / "cpuacct.usage").exists():
                u = int((g["cpuacct"] / "cpuacct.usage").read_text()) // 1000
                return u, int(re.search(r"^total_rss (\d+)", (g["memory"] / "memory.stat").read_text(), re.M).group(1))
            u = int(re.search(r"usage_usec (\d+)", (g[""] / "cpu.stat").read_text()).group(1))
            return u, int(re.search(r"^anon (\d+)", (g[""] / "memory.stat").read_text(), re.M).group(1))
        except (OSError, AttributeError, KeyError):
            return None, None

    @staticmethod
    def drops():
        """Audio packets the kernel threw away because RTPEngine or FreeSWITCH read too slowly."""
        n = 0
        for line in Path("/proc/net/udp").read_text().splitlines()[1:]:
            f = line.split()
            if 10000 <= int(f[1].rsplit(":", 1)[1], 16) < 25800:
                n += int(f[-1])
        return n

    @staticmethod
    def audio_ports():
        """(audio ports in use, audio ports there are) on RTPEngine's outside address."""
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.settimeout(2)
            try:
                s.sendto(b"load%d d7:command10:statisticse" % time.time_ns(), ("127.0.0.1", 2223))
                m = re.search(rb"5:portsd.*?4:usedi(\d+)e.*?6:totalsi(\d+)e", s.recv(65535), re.S)
            except OSError:
                m = None
        return (int(m.group(1)), int(m.group(2))) if m else (0, 0)

    @staticmethod
    def host():
        v = [int(x) for x in Path("/proc/stat").read_text().split("\n", 1)[0].split()[1:9]]
        return sum(v), v[3] + v[4]

    def run(self):
        last, lt, lh = {}, time.monotonic(), self.host()
        while not self.stop_ev.wait(2):
            now, h = time.monotonic(), self.host()
            if h[0] > lh[0]:
                self.total.append(100 * (1 - (h[1] - lh[1]) / (h[0] - lh[0])))
            for p, g in self.groups.items():
                u, m = self.usage(g)
                if u is None:
                    continue
                if p in last:
                    self.cpu[p].append((u - last[p]) / 1e4 / (now - lt))
                last[p] = u
                self.mem[p] = max(self.mem[p], m)
            lt, lh = now, h
            self.dropped = max(self.dropped, self.drops())
            self.ports = max(self.ports, self.audio_ports())
            m = re.match(r"\s*(\d+)", fs("show calls count") or "")
            if m:
                self.calls = max(self.calls, int(m.group(1)))

    def result(self):
        top = lambda v: round(statistics.mean(sorted(v)[-max(1, len(v) // 2):]), 1) if v else 0
        return {"host_cpu_pct": top(self.total),
                "cpu_cores": {p: round(top(v) / 100, 2) for p, v in self.cpu.items()},
                "memory_mb": {p: round(m / 1048576) for p, m in self.mem.items()}}


def audio(path):
    """30 s of A-law tones, so that a decoder has something to do."""
    if path.exists():
        return
    def alaw(s):
        sign = 0x80 if s >= 0 else 0
        s = min(abs(s), 32635)
        if s >= 256:
            e = int(math.log2(s)) - 7
            m = (s >> (e + 3)) & 0x0F
            v = (e << 4) | m
        else:
            v = s >> 4
        return (v | sign) ^ 0x55
    path.write_bytes(bytes(alaw(int(9000 * math.sin(2 * math.pi * 440 * i / 8000)
                                    + 5000 * math.sin(2 * math.pi * 1130 * i / 8000))) for i in range(240000)))


def scenario(src, dst, sound):
    """The phase 1 call scenario, with audio that lasts the whole call instead of a short recording."""
    s = src.read_text()
    s = re.sub(r'<exec play_pcap_audio="\[pcap\]"/>', f'<exec rtp_stream="{sound},-1,8,PCMA/8000"/>', s)
    s = s.replace("[media_port]", "[rtpstream_audio_port]")
    dst.write_text(s)


def sipp(args, out):
    return subprocess.Popen(["sipp", *args], stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)


def stat(path):
    """The last line of a SIPp statistics file."""
    try:
        with open(path) as f:
            rows = list(csv.reader(f, delimiter=";"))
        return dict(zip(rows[0], rows[-1]))
    except (OSError, IndexError):
        return {}


def level(n, a, ip, creds, work):
    pw = lambda e: creds[DOMAIN][e]["password"]
    called = RECORDED if a.recorded else CALLEE
    rate = min(a.rate, max(2, n))
    hold = max(a.hold, math.ceil(n / rate) + 10)  # all N calls are up together for at least 10 s
    log = open(work / f"sipp-{n}.log", "w")
    sh(*DC, "exec", "-T", "freeswitch", "touch", "/tmp/zc_load_mark")
    callee = None
    if a.pattern == "ext":
        reg = subprocess.run(["sipp", f"{ip}:5060", "-nostdin", "-s", called, "-au", called, "-ap", pw(called), "-key", "domain",
                              DOMAIN, "-m", "1", "-p", "25900", "-timeout", "10s", "-sf", str(ROOT / "tests/sipp/register.xml")],
                             stdout=log, stderr=log, stdin=subprocess.DEVNULL)
        if reg.returncode:
            raise RuntimeError("the called phone could not register")
        callee = sipp([f"{ip}:5060", "-nostdin", "-aa", "-rtp_echo", "-p", "25900", "-mp", "26000", "-l", "5000", "-timeout",
                       str(int(n / rate + hold + 60)) + "s", "-sf", str(ROOT / "tests/sipp/uas_answer.xml")], log)
        time.sleep(1)
    s = Sampler()
    s.start()
    st = work / f"stat-{n}.csv"
    caller = sipp([f"{ip}:5060", "-nostdin", "-s", called if a.pattern == "ext" else "9196", "-au", CALLER, "-ap", pw(CALLER),
                   "-key", "from_user", CALLER, "-key", "domain", DOMAIN, "-d", str(hold * 1000), "-m", str(n), "-l", str(n),
                   "-r", str(rate), "-p", "25800", "-min_rtp_port", "30000", "-max_rtp_port", "60000", "-rtp_threadtasks", "50",
                   "-trace_stat", "-stf", str(st), "-fd", "1", "-trace_err", "-error_file", str(work / f"errors-{n}.log"),
                   "-recv_timeout", str((hold + 40) * 1000), "-timeout", str(int(n / rate + hold + 60)) + "s",
                   "-sf", str(work / "uac.xml")], log)
    caller_status = caller.wait(n / rate + hold + 90)
    log.close()
    s.stop_ev.set()
    s.join(10)
    if callee:
        callee.terminate()
        callee.wait(20)
    time.sleep(3)  # call records are written after hang-up
    r = {"calls": n, "calls_per_second": rate, "hold_s": hold, "peak_calls": s.calls, **s.result()}
    v = stat(st)
    r["connected"] = int(v.get("SuccessfulCall(C)", 0))
    r["failed"] = n - r["connected"]
    r["packets_dropped"] = s.dropped
    r["audio_ports"], r["audio_ports_total"] = s.ports
    want = hold * 50  # 20 ms packets
    # A record with a missing figure counts too: it is a call whose audio nobody checked.
    rows = fs_records()
    samples = []
    for row in rows:
        fields = row.split()
        if len(fields) != 4:
            continue
        try:
            _, heard, sent, score = fields
            packets, mos = min(int(heard), int(sent)), float(score)
        except ValueError:
            continue
        if packets >= 0 and math.isfinite(mos):
            samples.append((packets, mos))
    r["sipp_exit"] = caller_status
    r["records"], r["invalid_records"] = len(rows), len(rows) - len(samples)
    r["good_audio_calls"] = sum(packets >= 0.97 * want for packets, _ in samples)
    r["worst_mos"] = min((score for _, score in samples), default=0)
    r["fewest_packets_pct"] = round(min((100 * packets / want for packets, _ in samples), default=0), 1)
    r["setup_ms"] = setup_times(v)
    r["passed"] = (caller_status == 0 and r["failed"] == 0 and r["peak_calls"] >= n
                   and r["records"] == n and r["good_audio_calls"] == n
                   and r["worst_mos"] >= 4 and r["setup_ms"]["p95"] <= 1000)
    return r


def fs_records():
    """One line for each call since the mark: seconds, packets heard from the caller, packets sent back, opinion score."""
    return sh(*DC, "exec", "-T", "freeswitch", "sh", "-c", """
      v() { sed -n "s/.*<$1>\\([^<]*\\)<.*/\\1/p" "$f" | head -1; }
      for f in $(find /var/log/freeswitch/xml_cdr -name 'a_*.xml' -newer /tmp/zc_load_mark); do
        echo "$(v billsec) $(v rtp_audio_in_packet_count) $(v rtp_audio_out_packet_count) $(v rtp_audio_in_mos)"
      done""", timeout=120).splitlines()


def setup_times(v):
    """INVITE to answer, from SIPp's response time buckets: the bucket's upper edge."""
    buckets = []
    for k, x in v.items():
        m = re.match(r"ResponseTimeRepartition(?:\w*)_?<(\d+)", k or "")
        if m:
            buckets.append((int(m.group(1)), int(x or 0)))
        elif re.match(r"ResponseTimeRepartition(?:\w*)_?>=", k or ""):
            buckets.append((10**9, int(x or 0)))
    total = sum(c for _, c in buckets)
    out = {"p50": 10**9, "p95": 10**9}
    for name, share in (("p50", 0.5), ("p95", 0.95)):
        run = 0
        for edge, c in sorted(buckets):
            run += c
            if total and run >= share * total:
                out[name] = edge
                break
    return out


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--pattern", choices=("ext", "echo"), default="ext")
    p.add_argument("--recorded", action="store_true", help="record every call (with --pattern ext)")
    p.add_argument("--levels", default="10,25,50,100")
    p.add_argument("--hold", type=int, default=20)
    p.add_argument("--rate", type=int, default=10, help="new calls per second while a level fills up")
    p.add_argument("--keep-going", action="store_true", help="go on after a level that failed")
    p.add_argument("--out", default="")
    a = p.parse_args()
    if a.recorded and a.pattern != "ext":
        p.error("--recorded goes with --pattern ext")
    if os.environ.get("LOAD_TEST_ISOLATED") != "yes":
        sys.exit("refused: this fills the machine with calls. On a test system without real users set LOAD_TEST_ISOLATED=yes")
    env = read_env()
    up = re.match(r"\s*(\d+)", fs("show calls count") or "")
    if not up or int(up.group(1)):
        sys.exit("refused: calls are in progress, or the phone system does not answer")
    others = sql(f"SELECT count(*) FROM cdrs c JOIN tenants t ON t.id = c.tenant_id WHERE t.sip_domain <> '{DOMAIN}' "
                 "AND c.start_stamp > now() - interval '1 hour'")
    if int(others):
        sys.exit(f"refused: {others} calls of other companies in the last hour; this looks like a system in use")
    creds = json.loads((COMPOSE / "secrets/sip-credentials.json").read_text())
    work = Path(a.out or f"/tmp/zc-load-{int(time.time())}")
    work.mkdir(parents=True, exist_ok=True)
    audio(work / "tone.al")
    scenario(ROOT / "tests/sipp/uac_auth.xml", work / "uac.xml", work / "tone.al")
    rep = {"format": "zenconnect-load/v1", "at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "machine": machine(),
           "pattern": a.pattern, "recorded": a.recorded, "callers_on_same_machine": True, "levels": []}
    for n in (int(x) for x in a.levels.split(",")):
        r = level(n, a, env["SIP_IP"], creds, work)
        rep["levels"].append(r)
        print(f"{'PASS' if r['passed'] else 'FAIL'} {n:4d} calls: connected {r['connected']}, good audio both ways {r['good_audio_calls']}, "
              f"answer p95 <{r['setup_ms']['p95']} ms, worst MOS {r['worst_mos']}, fewest packets {r['fewest_packets_pct']}%, "
              f"dropped {r['packets_dropped']}, audio ports {r['audio_ports']} of {r['audio_ports_total']}, "
              f"machine {r['host_cpu_pct']}% busy, " + ", ".join(f"{k} {v}" for k, v in r["cpu_cores"].items() if v >= 0.05), flush=True)
        (work / "report.json").write_text(json.dumps(rep, indent=1))
        if not r["passed"] and not a.keep_going:
            break
    good = [r["calls"] for r in rep["levels"] if r["passed"]]
    print(f"highest level that passed on this machine ({rep['machine']['cores']} cores, {rep['machine']['memory_gb']} GB): "
          f"{max(good) if good else 'none'}; report: {work}/report.json")
    return 0 if good else 1


if __name__ == "__main__":
    sys.exit(main())
