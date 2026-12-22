#!/usr/bin/env python3
"""Makes the spoken system prompts from text lists, in one voice for Arabic and English.

    texts/<group>.<lang>.json   {"name": "text to speak", ...}
    <lang>/<group>/<name>.wav   the result: 16 kHz mono 16-bit, committed with the text

Only prompts whose text, voice or settings changed are made again (made-from.json beside the files holds what each
one was made from), so changing the voice is an edit of VOICE below and one run. `--check` makes nothing and fails when a file is
missing or out of date; the unit tests run it, and it needs neither the model nor the packages below.

Making audio needs the model (Supertonic 3, runs offline) and three packages:

    pip install sherpa-onnx numpy
    curl -LO https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2
    tar xjf sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2
    python3 build.py --model sherpa-onnx-supertonic-3-tts-int8-2026-05-11 [group ...]

Licences: see README.md in this folder. A company's own recordings always win over these files.
"""
import argparse
import hashlib
import json
import pathlib
import sys
import wave

HERE = pathlib.Path(__file__).resolve().parent
RATE = 16000
ENGINE = "supertonic-3-int8-2026-05-11"
VOICE = {"ar": 4, "en": 4}      # speaker number in the model, the same person in both languages
SPEED = {"ar": 0.95, "en": 1.0}
STEPS = 16
PEAK = 0.7                      # about -3 dBFS: as loud as the other prompts, no clipping on G.711


def wanted(groups=()):
    """(lang, group, name, text) of every prompt in the text lists."""
    for f in sorted((HERE / "texts").glob("*.json")):
        group, lang = f.stem.rsplit(".", 1)
        if groups and group not in groups:
            continue
        for name, text in json.loads(f.read_text(encoding="utf-8")).items():
            yield lang, group, name, text


def fingerprint(lang, text):
    source = [text, ENGINE, VOICE[lang], SPEED[lang], STEPS, PEAK, RATE]
    return hashlib.sha256(json.dumps(source, ensure_ascii=False).encode()).hexdigest()[:16]


def made_from(folder):
    f = HERE / folder / "made-from.json"
    return json.loads(f.read_text()) if f.exists() else {}


def stale(groups=()):
    for lang, group, name, text in wanted(groups):
        rel = f"{lang}/{group}/{name}.wav"
        if made_from(f"{lang}/{group}").get(name) != fingerprint(lang, text) or not (HERE / rel).exists():
            yield rel, lang, text


def engine(model, threads):
    import sherpa_onnx
    d = pathlib.Path(model)
    parts = {k: str(d / f"{k}.int8.onnx") for k in ("duration_predictor", "text_encoder", "vector_estimator", "vocoder")}
    conf = sherpa_onnx.OfflineTtsSupertonicModelConfig(
        **parts, tts_json=str(d / "tts.json"), unicode_indexer=str(d / "unicode_indexer.bin"), voice_style=str(d / "voice.bin"))
    tts = sherpa_onnx.OfflineTts(sherpa_onnx.OfflineTtsConfig(
        model=sherpa_onnx.OfflineTtsModelConfig(supertonic=conf, num_threads=threads)))

    def speak(text, lang):
        g = sherpa_onnx.GenerationConfig()
        g.sid, g.num_steps, g.speed, g.extra = VOICE[lang], STEPS, SPEED[lang], {"lang": lang}
        a = tts.generate(text, g)
        return a.samples, a.sample_rate
    return speak


def finish(samples, rate):
    """Silence cut to a short lead and tail, one loudness, 16 kHz."""
    import numpy as np
    x = np.asarray(samples, dtype=np.float64)
    loud = np.flatnonzero(np.abs(x) > 0.01 * np.abs(x).max())
    x = x[max(0, loud[0] - int(0.03 * rate)):loud[-1] + int(0.08 * rate)]
    # low-pass before dropping samples (windowed sinc, cut just under half of the new rate)
    n = np.arange(-64, 65)
    cut = 0.46 * RATE / rate
    taps = 2 * cut * np.sinc(2 * cut * n) * np.hamming(len(n))
    x = np.convolve(x, taps / taps.sum(), mode="same")
    x = np.interp(np.arange(0, len(x) - 1, rate / RATE), np.arange(len(x)), x)
    fade = int(0.01 * RATE)
    x[:fade] *= np.linspace(0, 1, fade)
    x[-fade:] *= np.linspace(1, 0, fade)
    return (x / np.abs(x).max() * PEAK * 32767).astype("<i2").tobytes()


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("groups", nargs="*", help="only these text lists (default: all)")
    ap.add_argument("--model", help="folder of the unpacked model")
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--check", action="store_true", help="fail when a prompt is missing or out of date")
    a = ap.parse_args()
    todo = list(stale(a.groups))
    if a.check:
        for rel, _, _ in todo:
            print("out of date:", rel)
        sys.exit(1 if todo else 0)
    if not todo:
        return print("all prompts are up to date")
    if not a.model:
        ap.error(f"{len(todo)} prompts to make: --model is needed")
    speak = engine(a.model, a.threads)
    for i, (rel, lang, text) in enumerate(todo, 1):
        out = HERE / rel
        out.parent.mkdir(parents=True, exist_ok=True)
        with wave.open(str(out), "wb") as w:
            w.setnchannels(1), w.setsampwidth(2), w.setframerate(RATE)
            w.writeframes(finish(*speak(text, lang)))
        lock = made_from(out.parent.relative_to(HERE))
        lock[out.stem] = fingerprint(lang, text)
        (out.parent / "made-from.json").write_text(json.dumps(lock, indent=0, sort_keys=True) + "\n")
        print(f"{i}/{len(todo)} {rel}")


if __name__ == "__main__":
    main()
