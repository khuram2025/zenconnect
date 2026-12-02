# Spike: media streaming transport for the AI voice agent and copilot (2026-12-03)

**Question:** which transport carries call audio between FreeSWITCH and the
voice runtime, given the targets of ≤100 ms play-out buffer, instant `clear`,
accurate `mark`, and 2-channel listen?

**Decision (Husnain, 2026-12-02):** build our own small gateway
(`services/media-gateway`). No third-party FreeSWITCH modules.

## 1. Module evaluation (paper only, nothing kept)

| | mod_audio_stream (amigniter) | mod_audio_fork (drachtio) |
|--|--|--|
| License | Community Edition v1.1.0: AGPL-3.0-only + FreeSWITCH linking exception | MIT |
| Upstream | active | original drachtio repo and jambonz/freeswitch-modules no longer reachable; only forks |
| Listen (FS → WS) | raw L16 frames, mono / mixed / stereo, extra headers, `send_text` | raw L16, mono / stereo |
| Return path | base64 JSON → written to a file → event → app plays the file. Streamed bidirectional audio only in the commercial edition | `playAudio` JSON → file → event (same) |
| ≤100 ms buffer / instant clear | no (file-based) | no (file-based) |

Neither meets the return-path targets in an open edition. AGPL would add
source-offer duties for the appliance.

## 2. Our gateway

- **Design:**
  - A minimal SIP UAS on `SIP_IP:5098` (only FreeSWITCH can reach it).
  - RTP on 127.0.0.1, codecs L16 8/16 kHz, PCMU, PCMA and telephone-event.
  - A WebSocket client per stream.
  - A 20 ms monotonic play-out clock with a buffer capped at 100 ms.
  - About 600 lines of Python. Standard library plus `websockets==15.0.1`.
- **How calls reach it:**
  - Bidirectional: FreeSWITCH bridges the caller to the gateway leg.
  - Listen: a gateway leg runs `eavesdrop` on the call.
- **Wire byte order:** L16 on the RTP side is network byte order
  (FreeSWITCH 1.10 complies). The WebSocket side is little-endian.

## 3. Measurements (dev VM: 2 vCPU, 2 GB, all services running)

The harness is `tests/tools/media_spike.py`, wrapped by `tests/phase1c_test.sh`.
Callers are SIP/TCP through Kamailio with PCMA through RTPEngine, so every
number includes the full edge path.

| Metric | Result | Notes |
|--------|--------|-------|
| Listen frame timing (16 kHz, 640 B frames) | p50 20.0 ms, p99 20.7-20.9 ms, max 21.4 ms | 327 frames in 6.5 s, none lost |
| Bidirectional play-out buffer depth | p50 0 ms, p99 80 ms, max 80 ms (cap 100 ms) | runtime pacing at real time; bursts beyond the cap are dropped and counted |
| `clear` to silence at the caller | 35-58 ms over 6 runs (cleared 80-100 ms of queued audio) | the gateway empties its buffer at once; the rest is the next 20 ms tick plus FreeSWITCH, RTPEngine and network |
| `mark` echo vs caller hearing that point | 20-41 ms early, ±1 ms within a call | fires when the frame goes to FreeSWITCH; FreeSWITCH and RTPEngine add the rest |
| Added round trip (mouth-to-ear) vs FreeSWITCH's own echo | +6.7 to +28.5 ms over 5 runs (≈3-14 ms each way) | dominated by how the 20 ms play-out tick lines up |
| WebSocket connect | 1.5-2.3 ms (loopback) | |
| CPU / RAM, 10 streams | gateway 19-20 % of one core, 19-25 MiB; FreeSWITCH 11 %; RTPEngine 5 % | |
| CPU / RAM, 25 streams | gateway 48-54 %, 21-22 MiB; FreeSWITCH 25 %; RTPEngine 12-13 % | |
| CPU / RAM, 40 streams | gateway 67-75 %, 24-27 MiB; FreeSWITCH 33-40 %; RTPEngine 15-19 %; play-out p99 21.8-23.2 ms; 40/40 callers hear their echo | host free ~1.08-1.10 GB |
| Per stream | ≈1.8 % of one core, ≈0.2 MiB in the gateway; ≈1 % FreeSWITCH, ≈0.45 % RTPEngine | |
| Max concurrent on this VM | **40 measured.** The hard limit is RTPEngine's 200-port RTP range (4 ports per call, about 45 calls). One gateway process would saturate one core at about 50-55 streams | more needs a wider RTP range and more gateway processes (one per core) |

Not measured: 8 kHz streams, and wss:// to a remote runtime. TLS adds about
one handshake RTT at connect.

## 4. Limits found

- **No per-leg stereo in listen mode.** Stock `eavesdrop` mixes both
  directions. The stream says so with `legs: "mixed"`, `channels: 1` (the
  ADR 0010 mono fallback) and sends mono. Real
  2-channel audio needs a FreeSWITCH media bug, meaning a module, which we
  ruled out, or two recordings.
- **Eavesdrop rate.** The gateway leg must use the target call's rate. At a
  mismatched rate FreeSWITCH delivers only half the frames. pbx-control now
  picks the native rate and the gateway resamples.
- **Gateway CPU** is per-packet asyncio work (about 200 events per second per
  stream), not codec maths. A faster event loop (e.g. uvloop) or more
  processes scale it.

## 5. Recommendation

Use the in-house gateway as the transport for the AI voice agent
(bidirectional) and copilot (listen, mono mixed). It meets every target except
2-channel listen:
- buffer ≤100 ms;
- clear well under 100 ms;
- marks within one to two frames;
- a few tens of ms added latency;
- under 2 % of a core per stream.

If the copilot needs speaker separation, decide between a media-bug module
(license review) and diarisation in the runtime.
