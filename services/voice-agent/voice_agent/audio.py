"""PCM helpers. Call audio is 16-bit signed little-endian mono (L16) in 20 ms frames.

No numpy: the runtime is a control loop, not a DSP engine, and the appliance image stays small.
"""

from __future__ import annotations

import math
import random
import sys
from array import array

FRAME_MS = 20
SAMPLE_WIDTH = 2
SUPPORTED_RATES = (8000, 16000, 24000)


def frame_bytes(sample_rate: int, ms: int = FRAME_MS) -> int:
    return sample_rate * ms // 1000 * SAMPLE_WIDTH


def ms_of(pcm_len_bytes: int, sample_rate: int) -> float:
    return pcm_len_bytes / SAMPLE_WIDTH / sample_rate * 1000.0


def _samples(pcm: bytes) -> array:
    a = array("h")
    a.frombytes(pcm[: len(pcm) - (len(pcm) % 2)])
    if sys.byteorder != "little":
        a.byteswap()
    return a


def _bytes(a: array) -> bytes:
    if sys.byteorder != "little":
        a = array("h", a)
        a.byteswap()
    return a.tobytes()


def rms(pcm: bytes) -> float:
    """Root mean square of a frame, 0..32768."""
    s = _samples(pcm)
    if not s:
        return 0.0
    return math.sqrt(sum(x * x for x in s) / len(s))


def dbfs(pcm: bytes) -> float:
    r = rms(pcm)
    return -120.0 if r < 1 else 20.0 * math.log10(r / 32768.0)


def silence(ms: float, sample_rate: int) -> bytes:
    return b"\x00\x00" * int(sample_rate * ms / 1000)


def tone(ms: float, sample_rate: int, freq: float = 220.0, amplitude: float = 0.2) -> bytes:
    n = int(sample_rate * ms / 1000)
    a = array("h", (int(amplitude * 32767 * math.sin(2 * math.pi * freq * i / sample_rate)) for i in range(n)))
    return _bytes(a)


def noise(ms: float, sample_rate: int, amplitude: float = 0.1, seed: int | None = None) -> bytes:
    """Speech-like stand-in: amplitude-modulated noise (syllable rate ~4 Hz)."""
    rnd = random.Random(seed)
    n = int(sample_rate * ms / 1000)
    out = array("h")
    for i in range(n):
        env = 0.6 + 0.4 * math.sin(2 * math.pi * 4.0 * i / sample_rate)
        out.append(int(max(-1.0, min(1.0, rnd.gauss(0, amplitude) * env)) * 32767))
    return _bytes(out)


def resample(pcm: bytes, src_rate: int, dst_rate: int) -> bytes:
    """Linear-interpolation resampler. Good enough for speech between 8, 16 and 24 kHz;
    a production build can swap in soxr without changing callers."""
    if src_rate == dst_rate or not pcm:
        return pcm
    s = _samples(pcm)
    n_out = int(len(s) * dst_rate / src_rate)
    out = array("h")
    ratio = src_rate / dst_rate
    last = len(s) - 1
    for i in range(n_out):
        pos = i * ratio
        j = int(pos)
        frac = pos - j
        a = s[j]
        b = s[j + 1] if j < last else s[last]
        out.append(int(a + (b - a) * frac))
    return _bytes(out)


def frames(pcm: bytes, sample_rate: int, ms: int = FRAME_MS) -> list[bytes]:
    """Split PCM into whole frames; the last frame is zero-padded."""
    fb = frame_bytes(sample_rate, ms)
    out = [pcm[i : i + fb] for i in range(0, len(pcm), fb)]
    if out and len(out[-1]) < fb:
        out[-1] = out[-1] + b"\x00" * (fb - len(out[-1]))
    return out


def deinterleave_first(pcm: bytes) -> bytes:
    """Channel 0 of 2-channel interleaved L16 (ADR media streams: ch0 = caller)."""
    s = _samples(pcm)
    return _bytes(s[0::2])


def to_wav(pcm: bytes, sample_rate: int) -> bytes:
    import struct

    data_len = len(pcm)
    header = b"RIFF" + struct.pack("<I", 36 + data_len) + b"WAVE"
    header += b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, sample_rate, sample_rate * 2, 2, 16)
    header += b"data" + struct.pack("<I", data_len)
    return header + pcm


def from_wav(data: bytes) -> tuple[bytes, int]:
    """Return (pcm, sample_rate) from a 16-bit mono PCM WAV."""
    import struct

    if data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise ValueError("not a WAV file")
    pos = 12
    rate = 0
    channels = 1
    while pos + 8 <= len(data):
        cid = data[pos : pos + 4]
        size = struct.unpack("<I", data[pos + 4 : pos + 8])[0]
        body = data[pos + 8 : pos + 8 + size]
        if cid == b"fmt ":
            fmt, channels, rate, _, _, bits = struct.unpack("<HHIIHH", body[:16])
            if fmt != 1 or bits != 16:
                raise ValueError("only 16-bit PCM WAV is supported")
        elif cid == b"data":
            pcm = body
            if channels == 2:
                pcm = deinterleave_first(pcm)
            return pcm, rate
        pos += 8 + size + (size & 1)
    raise ValueError("WAV has no data chunk")
