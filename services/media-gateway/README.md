# media-gateway

Our own SIP/RTP ↔ WebSocket bridge for call media: AI voice agent (bidirectional)
and copilot (listen). Contract: `docs/adr/0004-pbx-events.md` §7; measurements:
`docs/spikes/2026-12-media-gateway.md`.

- pbx-control registers a stream (`POST 127.0.0.1:8100/streams`), then FreeSWITCH
  dials `zcgw-<stream_id>@SIP_IP:5098` (bridge for bidirectional, `eavesdrop` for listen).
- Media: RTP on 127.0.0.1 (L16 8/16 kHz preferred, PCMU/PCMA accepted, RFC 2833 DTMF).
- AMD (`mode: "amd"`, no WebSocket): an eavesdrop leg on a `call.cmd.dial` call feeds an
  energy/silence detector (human / machine / unknown, ADR 0004 section 4); the result is in
  `GET /streams/<id>/stats` (`amd`) and pbx-control publishes `call.amd`.
- Runtime side: WebSocket client to `url?token=<token>` (also `Authorization: Bearer`); first message
  `{type:"start",...}`, then 20 ms L16 LE frames; JSON dtmf/pause/resume/stop/mark.
  The runtime ends a session with `{type:"end", reason, outcome}`; a close without it
  makes pbx-control run the fallback (ADR 0011). The gateway pings the runtime every
  `WS_PING_INTERVAL_S` (0.5 s) and ends the stream when a pong is `WS_PING_TIMEOUT_S` (1.25 s)
  late, waiting at most `WS_CLOSE_TIMEOUT_S` (0.25 s) for the close handshake, so a hung
  runtime is noticed as fast as a dead one (build plan P2-07).
- Bidirectional return audio: play-out buffer capped at 100 ms, `clear` empties it at
  once, `mark` echoed when reached.
- Control API (loopback only): `POST /streams`, `POST /streams/<id>/pause|resume`,
  `DELETE /streams/<id>`, `GET /streams/<id>/stats`, `GET /stats`, `GET /healthz`. `GET /stats` names the call of
  each stream: pbx-control asks it for the streams that a payment must pause, also those from before its own restart.
- Nothing is opened in ufw: SIP 5098 (host address, only FreeSWITCH is accepted),
  RTP 22000-22999 and control 8100 on loopback.

Standard library + `websockets==15.0.1`. Tests: `make test-phase1c`.
