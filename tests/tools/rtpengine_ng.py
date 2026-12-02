#!/usr/bin/env python3
"""Minimal RTPEngine ng-protocol client (bencode over UDP), stdlib only.

  rtpengine_ng.py list                 -> call-ids, one per line
  rtpengine_ng.py stats <call-id>      -> per-leg packet counters as JSON
  rtpengine_ng.py raw '<json dict>'    -> send any command, print JSON reply
"""
import json
import os
import socket
import sys

ADDR = ("127.0.0.1", int(os.environ.get("RTPE_NG_PORT", "2223")))


def benc(x):
    if isinstance(x, bool):
        x = int(x)
    if isinstance(x, int):
        return b"i%de" % x
    if isinstance(x, str):
        x = x.encode()
    if isinstance(x, bytes):
        return b"%d:%s" % (len(x), x)
    if isinstance(x, list):
        return b"l" + b"".join(benc(i) for i in x) + b"e"
    if isinstance(x, dict):
        return b"d" + b"".join(benc(k) + benc(v) for k, v in sorted(x.items())) + b"e"
    raise TypeError(type(x))


def bdec(b, i=0):
    c = b[i:i + 1]
    if c == b"i":
        j = b.index(b"e", i)
        return int(b[i + 1:j]), j + 1
    if c == b"l":
        i += 1
        out = []
        while b[i:i + 1] != b"e":
            v, i = bdec(b, i)
            out.append(v)
        return out, i + 1
    if c == b"d":
        i += 1
        out = {}
        while b[i:i + 1] != b"e":
            k, i = bdec(b, i)
            v, i = bdec(b, i)
            out[k] = v
        return out, i + 1
    j = b.index(b":", i)
    n = int(b[i:j])
    s = b[j + 1:j + 1 + n]
    try:
        s = s.decode()
    except UnicodeDecodeError:
        pass
    return s, j + 1 + n


def ng(cmd):
    cookie = os.urandom(4).hex().encode()
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(3)
    s.sendto(cookie + b" " + benc(cmd), ADDR)
    data, _ = s.recvfrom(65535)
    _, payload = data.split(b" ", 1)
    return bdec(payload)[0]


def stats(call_id):
    r = ng({"command": "query", "call-id": call_id})
    legs = []
    for tag, t in (r.get("tags") or {}).items():
        for m in t.get("medias", []):
            for st in m.get("streams", []):
                legs.append({
                    "tag": tag,
                    "interface": m.get("interface") or st.get("interface", ""),
                    "protocol": m.get("protocol", ""),
                    "local_port": st.get("local port"),
                    "endpoint": st.get("endpoint", {}).get("address"),
                    "packets": st.get("stats", {}).get("packets", 0),
                    "rtcp": "RTCP" in st.get("flags", []),
                })
    return {"result": r.get("result"), "legs": legs}


if __name__ == "__main__":
    if sys.argv[1] == "list":
        for c in ng({"command": "list", "limit": "100"}).get("calls", []):
            print(c)
    elif sys.argv[1] == "stats":
        print(json.dumps(stats(sys.argv[2])))
    else:
        print(json.dumps(ng(json.loads(sys.argv[2])), default=str))
