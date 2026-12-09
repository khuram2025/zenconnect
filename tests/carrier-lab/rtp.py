#!/usr/bin/env python3
"""Lab RTP probe. send <src_ip> <src_port> <dst_ip> <dst_port> [count]: send PCMA RTP packets (20 ms).
recv <ip> <port> <seconds>: count RTP packets received and print the count and the source(s)."""
import socket
import struct
import sys
import time

if sys.argv[1] == "send":
    src, sport, dst, dport = sys.argv[2], int(sys.argv[3]), sys.argv[4], int(sys.argv[5])
    n = int(sys.argv[6]) if len(sys.argv) > 6 else 50
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind((src, sport))
    for i in range(n):
        s.sendto(struct.pack("!BBHII", 0x80, 8, i, i * 160, 0x5A5A0001) + b"\xd5" * 160, (dst, dport))
        time.sleep(0.02)
    print(f"sent {n}")
else:
    ip, port, secs = sys.argv[2], int(sys.argv[3]), float(sys.argv[4])
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind((ip, port))
    s.settimeout(0.2)
    end, n, srcs = time.time() + secs, 0, set()
    while time.time() < end:
        try:
            data, a = s.recvfrom(2048)
        except socket.timeout:
            continue
        if len(data) >= 12 and data[0] >> 6 == 2:
            n += 1
            srcs.add(f"{a[0]}:{a[1]}")
    print(f"received {n} from {','.join(sorted(srcs)) or '-'}")
