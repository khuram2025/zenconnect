#!/usr/bin/env python3
"""Size of the phone system: how many calls at once the settings leave room for (docs/ops/sizing.md).

  size.py show              what .env allows now, and what this server has
  size.py small             40 calls at once: the defaults
  size.py medium            100 calls at once
  size.py large             200 calls at once
  size.py --calls 350       any other number; run the load test before you rely on it

One call here is a call between two phones, or between a phone and an outside line: two legs, four audio ports.
A caller in a menu, a queue or voicemail takes half of that.

Writes the settings to .env beside this script (or --env FILE) and prints what is left to do: open the audio
ports in the firewall, then replace the affected services. It changes nothing that is running.
"""
import argparse
import os
import re
import sys
import tempfile
from pathlib import Path

SIZES = {"small": 40, "medium": 100, "large": 200}
RTP_FIRST = 16384         # RTPEngine, open to phones and carriers
RTP_LAST_ALLOWED = 19999  # FreeSWITCH's own ports begin at 20000, on the loopback address
FS_FIRST = 20000
FS_LAST_ALLOWED = 32767   # above are the ports the kernel hands out
MAX_CALLS = 720           # what fits into RTPEngine's range with the reserve
# what docker-compose.yml uses when .env does not say otherwise
DEFAULTS = {"RTP_PORT_MIN": RTP_FIRST, "RTP_PORT_MAX": 16584, "FS_MAX_SESSIONS": 1000, "FS_SESSIONS_PER_SECOND": 30,
            "FS_RTP_PORT_MIN": FS_FIRST, "FS_RTP_PORT_MAX": 21999, "FREESWITCH_MEM_LIMIT": "1g"}


def settings(calls):
    """The settings for this many calls, only those that differ from the defaults."""
    out = {}
    if calls > SIZES["small"]:
        ports = -(-calls * 4 * 5 // 4 // 100) * 100  # four a call and a quarter in reserve, in hundreds
        out["RTP_PORT_MAX"] = min(RTP_FIRST + ports - 1, RTP_LAST_ALLOWED)
    sessions = -(-calls * 2 * 5 // 4 // 100) * 100
    if sessions > DEFAULTS["FS_MAX_SESSIONS"]:
        out["FS_MAX_SESSIONS"] = sessions
        out["FS_RTP_PORT_MAX"] = min(FS_FIRST + 2 * sessions - 1, FS_LAST_ALLOWED)
        out["FREESWITCH_MEM_LIMIT"] = "2g"
    return out


def room(env):
    """How many calls between two phones the settings allow, and which of them ends first."""
    get = lambda k: int(env.get(k) or DEFAULTS[k])
    limits = [((get("RTP_PORT_MAX") - get("RTP_PORT_MIN") + 1) // 4, "audio ports (RTP_PORT_MAX)"),
              (get("FS_MAX_SESSIONS") // 2, "call legs (FS_MAX_SESSIONS)"),
              ((get("FS_RTP_PORT_MAX") - get("FS_RTP_PORT_MIN") + 1) // 4, "audio ports inside the server (FS_RTP_PORT_MAX)")]
    return min(limits)


def read(path):
    env = {}
    for line in path.read_text().splitlines():
        m = re.match(r"([A-Z][A-Z0-9_]*)=(.*)", line)
        if m:
            env[m.group(1)] = m.group(2).strip().strip("'\"")
    return env


def write(path, new):
    """Sets or removes the size settings; every other line stays as it is."""
    keys = set(DEFAULTS) - {"RTP_PORT_MIN", "FS_RTP_PORT_MIN", "FS_SESSIONS_PER_SECOND"}
    lines = [x for x in path.read_text().splitlines() if x.split("=", 1)[0] not in keys]
    lines += [f"{k}={v}" for k, v in new.items()]
    st = path.stat()
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".env.")
    try:
        with os.fdopen(fd, "w") as f:
            f.write("\n".join(lines) + "\n")
        os.chmod(tmp, st.st_mode & 0o777)
        if os.geteuid() == 0:
            os.chown(tmp, st.st_uid, st.st_gid)
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("size", nargs="?", choices=["show", *SIZES])
    p.add_argument("--calls", type=int)
    p.add_argument("--env", default=str(Path(__file__).resolve().parent / ".env"))
    a = p.parse_args()
    if (a.size is None) == (a.calls is None):
        p.error("say show, small, medium, large or --calls N")
    path = Path(a.env)
    if not path.is_file():
        sys.exit(f"{path} is not there: set the appliance up first")
    env = read(path)
    if a.size == "show":
        n, why = room(env)
        mem = int(re.search(r"MemTotal:\s+(\d+)", Path("/proc/meminfo").read_text()).group(1)) / 1048576
        print(f"room for {n} calls at once between two phones; the first to run out: {why}")
        print(f"this server: {os.cpu_count()} processor cores, {mem:.1f} GB of memory. "
              "Whether it carries that many calls, only a load test tells (docs/ops/sizing.md)")
        return
    calls = a.calls if a.calls is not None else SIZES[a.size]
    if not 1 <= calls <= MAX_CALLS:
        sys.exit(f"one server takes 1 to {MAX_CALLS} calls at once with these port ranges")
    new = settings(calls)
    odd = [k for k in ("RTP_PORT_MIN", "FS_RTP_PORT_MIN") if env.get(k) and int(env[k]) != DEFAULTS[k]]
    if odd:
        sys.exit(f"{' and '.join(odd)} in {path} are not the usual ones: choose the port ranges by hand")
    before = dict(DEFAULTS, **{k: v for k, v in env.items() if k in DEFAULTS and v})
    after = dict(DEFAULTS, **new)
    changed = {k for k in DEFAULTS if k != "FS_SESSIONS_PER_SECOND" and str(before[k]) != str(after[k])}
    if not changed:
        print(f"already set for {calls} calls at once")
        return
    write(path, new)
    print(f"set for {calls} calls at once: " + ", ".join(f"{k} {before[k]} -> {after[k]}" for k in DEFAULTS if k in changed))
    if calls not in SIZES.values():
        print("this is not one of the tested sizes: run tests/load/calls.py on a server like this one first")
    todo = []
    if int(after["RTP_PORT_MAX"]) > int(before["RTP_PORT_MAX"]):
        todo.append(f"open UDP {after['RTP_PORT_MIN']}-{after['RTP_PORT_MAX']} to phones and carriers in every firewall on the way "
                    f"(on this server: ufw allow {after['RTP_PORT_MIN']}:{after['RTP_PORT_MAX']}/udp). A closed port is a call without audio")
    services = [s for s, k in (("rtpengine", "RTP_"), ("freeswitch", "F")) if any(c.startswith(k) for c in changed)]
    todo.append(f"replace the services at a moment without calls: zenctl rollout {' '.join(services)}")
    for i, t in enumerate(todo, 1):
        print(f"{i}. {t}")


if __name__ == "__main__":
    main()
