#!/usr/bin/env python3
"""Write a G.711 A-law RTP capture for SIPp's play_pcap_audio: a speech-like burst, then silence.

    tone_pcap.py OUT.pcap [tone_ms] [silence_ms]

The AI voice agent and conv-intel find speech by energy, so a two-tone burst counts as one caller utterance and the
silence after it ends the turn. No speech key is needed: conv-intel's offline mock turns each utterance into the
next line of its test script (SPEECH_MOCK_SCRIPT).
"""
import math
import struct
import sys


def alaw(x: int) -> int:
    """16-bit linear PCM sample -> A-law byte (ITU-T G.711)."""
    sign = 0x80 if x >= 0 else 0
    if x < 0:
        x = -x - 1
    x = min(x, 32767) >> 3  # 13-bit magnitude
    if x < 32:
        v = x >> 1
    else:
        seg = x.bit_length() - 5  # 1..7
        v = (seg << 4) | ((x >> seg) & 0x0F)
    return (v | sign) ^ 0x55


def main() -> None:
    out = sys.argv[1]
    tone_ms = int(sys.argv[2]) if len(sys.argv) > 2 else 1500
    silence_ms = int(sys.argv[3]) if len(sys.argv) > 3 else 3000
    rate, frame = 8000, 160
    samples = []
    for i in range(rate * tone_ms // 1000):
        t = i / rate
        env = min(1.0, i / 400, (rate * tone_ms // 1000 - i) / 400)  # 50 ms fade in/out
        samples.append(int(env * (6000 * math.sin(2 * math.pi * 310 * t) + 4000 * math.sin(2 * math.pi * 720 * t))))
    samples += [0] * (rate * silence_ms // 1000)
    payload = bytes(alaw(s) for s in samples)
    with open(out, "wb") as f:
        f.write(struct.pack("<IHHiIII", 0xA1B2C3D4, 2, 4, 0, 0, 65535, 1))  # pcap, Ethernet
        for n in range(len(payload) // frame):
            rtp = struct.pack(">BBHII", 0x80, 8, (1000 + n) & 0xFFFF, n * frame, 0x5A5A0001) + payload[n * frame:(n + 1) * frame]
            udp = struct.pack(">HHHH", 6000, 6002, 8 + len(rtp), 0) + rtp
            ip = struct.pack(">BBHHHBBH4s4s", 0x45, 0, 20 + len(udp), n & 0xFFFF, 0, 64, 17, 0,
                             bytes([10, 0, 0, 1]), bytes([10, 0, 0, 2]))
            csum = sum(struct.unpack(">10H", ip))
            csum = (csum & 0xFFFF) + (csum >> 16)
            ip = ip[:10] + struct.pack(">H", ~csum & 0xFFFF) + ip[12:]
            pkt = b"\x00\x00\x00\x00\x00\x02" + b"\x00\x00\x00\x00\x00\x01" + b"\x08\x00" + ip + udp
            us = n * 20000
            f.write(struct.pack("<IIII", us // 1000000, us % 1000000, len(pkt), len(pkt)) + pkt)


if __name__ == "__main__":
    main()
