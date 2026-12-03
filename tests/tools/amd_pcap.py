#!/usr/bin/env python3
"""Write PCMA RTP pcap files for the lab trunk's SIPp UAS (play_pcap_audio), for AMD tests.

  amd_pcap.py <out_dir>  ->  human.pcap  machine.pcap  silence.pcap   (6 s each, 20 ms packets)

human:   0.4 s quiet, a 0.6 s two-syllable "hello", then quiet (a person answering and waiting)
machine: 0.3 s quiet, then syllables of 220-300 ms with 60-120 ms gaps for the rest (a recorded greeting)
silence: quiet line noise only
The "speech" is synthetic (harmonics of ~140 Hz under a syllable envelope): enough for an energy/silence
detector, not for anything that listens to the words. Generated at test time; nothing binary is committed.
"""
import math
import os
import random
import struct
import sys

RATE, FRAME = 8000, 160


SEG_END = (0x1F, 0x3F, 0x7F, 0xFF, 0x1FF, 0x3FF, 0x7FF, 0xFFF)


def lin2alaw(s):
    """G.711 A-law (the classic Sun g711.c algorithm), 16-bit linear in."""
    v = max(-32768, min(32767, int(s))) >> 3
    if v >= 0:
        mask = 0xD5
    else:
        mask = 0x55
        v = -v - 1
    seg = next((i for i, e in enumerate(SEG_END) if v <= e), 8)
    if seg >= 8:
        return 0x7F ^ mask
    aval = seg << 4
    aval |= (v >> 1) & 0x0F if seg < 2 else (v >> seg) & 0x0F
    return aval ^ mask


def voiced(t, f0=140.0, amp=9000.0):
    return amp * (0.6 * math.sin(2 * math.pi * f0 * t) + 0.3 * math.sin(2 * math.pi * 2 * f0 * t)
                  + 0.1 * math.sin(2 * math.pi * 3 * f0 * t))


def render(segments, total_s=6.0, seed=1):
    """segments: list of (start_s, dur_s) voiced syllables."""
    rnd = random.Random(seed)
    out = []
    for i in range(int(total_s * RATE)):
        t = i / RATE
        v = rnd.gauss(0, 25)  # quiet line noise
        for a, d in segments:
            if a <= t < a + d:
                env = math.sin(math.pi * (t - a) / d)  # syllable envelope
                v += env * voiced(t)
        out.append(v)
    return out


def write_pcap(path, samples):
    with open(path, "wb") as f:
        f.write(struct.pack("<IHHiIII", 0xA1B2C3D4, 2, 4, 0, 0, 65535, 1))
        seq, ts, ssrc = 1000, 0, 0x5A1D0001
        for n, i in enumerate(range(0, len(samples) - FRAME + 1, FRAME)):
            payload = bytes(lin2alaw(x) for x in samples[i:i + FRAME])
            rtp = struct.pack("!BBHII", 0x80, 8, seq & 0xFFFF, ts & 0xFFFFFFFF, ssrc) + payload
            udp = struct.pack("!HHHH", 40000, 40002, 8 + len(rtp), 0) + rtp
            ip = struct.pack("!BBHHHBBH4s4s", 0x45, 0, 20 + len(udp), n & 0xFFFF, 0, 64, 17, 0,
                             bytes([10, 0, 0, 1]), bytes([10, 0, 0, 2])) + udp
            eth = b"\x00\x11\x22\x33\x44\x55" + b"\x00\x11\x22\x33\x44\x66" + b"\x08\x00" + ip
            usec = n * 20000
            f.write(struct.pack("<IIII", usec // 1000000, usec % 1000000, len(eth), len(eth)) + eth)
            seq += 1
            ts += FRAME


def main():
    out = sys.argv[1]
    os.makedirs(out, exist_ok=True)
    write_pcap(os.path.join(out, "human.pcap"), render([(0.4, 0.3), (0.72, 0.3)]))
    segs, t, rnd = [], 0.3, random.Random(7)
    while t < 5.9:
        d = rnd.uniform(0.22, 0.30)
        segs.append((t, d))
        t += d + rnd.uniform(0.06, 0.12)
    write_pcap(os.path.join(out, "machine.pcap"), render(segs, seed=2))
    write_pcap(os.path.join(out, "silence.pcap"), render([], seed=3))
    print("ok")


if __name__ == "__main__":
    main()
