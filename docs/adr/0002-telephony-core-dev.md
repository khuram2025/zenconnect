# ADR 0002: Phase 1 telephony core on the dev VM

- Status: Accepted
- Date: 2026-12-02

## Context

Phase 1 of the master plan calls for a carrier-grade SIP edge (Kamailio HA +
RTPEngine), a FreeSWITCH PBX cluster, BYOC trunking, E911 and a WebRTC
softphone, with exit gates such as 500 CPS / 2,000 SRTP legs per edge pair and
a 24-hour soak at 1,000 concurrent calls. None of those numbers can be
measured on a 2 vCPU / 2 GB VM. We still want the call path, security
controls and test harness in place so later work only scales them out.

## Decision

1. **Topology:** phones and trunks talk only to **Kamailio** (UDP/TCP 5060,
   TLS 5061). Kamailio relays to **FreeSWITCH** on the host address, port
   5070, which `ufw` does not open, so FreeSWITCH is unreachable from the LAN.
   Both containers use host networking (SIP/RTP need the real LAN address and
   the 16384-16584/udp RTP range).
2. **Registrar:** FreeSWITCH authenticates (digest) and stores registrations.
   Kamailio adds a `Path` header (`add_path_received`), so FreeSWITCH stores
   `fs_path` and calls to a phone go back through the edge.
3. **Edge security:** `pike` flood detection (>30 requests / 2 s per source
   IP) and a scanner user-agent list feed an `htable` ban list (5 minutes,
   silent drop). The host itself is trusted. `sanity` and `maxfwd` checks on
   every request. TLS 1.2+ (1.3 negotiated) with a self-signed dev
   certificate; the appliance PKI arrives with ZTP in Phase 2.
4. **Images:** FreeSWITCH 1.10.12 from Alpine 3.22's official packages
   (sample config with overrides: RTP range, ports, secrets from `.env`,
   ESL on loopback, XML CDRs on). Kamailio 6.0.5 from Ubuntu 26.04's
   packages, because Alpine's musl build of the `tls` module segfaults at
   start-up.
5. **Media:** FreeSWITCH anchors media itself on the RTP range. RTPEngine is
   deferred to the WebRTC/NAT work, where it is actually needed (ICE/DTLS,
   SRTP bridging).

## Deferred (needs larger hardware, carriers or a browser client)

- Active-Active Kamailio with keepalived, and a FreeSWITCH cluster.
- RTPEngine, SRTP, WebRTC softphone and Call Flip.
- BYOC trunks, LCR/QBR, STIR/SHAKEN (needs carrier accounts).
- E911 (PIDF-LO location injection, security-desk alert).
- Multi-tenant SIP domains loaded from PostgreSQL (`mod_xml_curl` / Kamailio
  `domain` module), replacing the sample single-domain directory.
- Topology hiding (`topoh`) once the Path / Record-Route interplay is tested.
- The 45-flow PBX matrix, 500 CPS / 2,000-leg load and 24-hour soak.

## Consequences

- `tests/phase1_test.sh` exercises the whole path with SIPp: registration,
  echo, extension-to-extension (through Path), 5-party conference, voicemail,
  a 200-call load run with RTP on every call, and the flood ban.
- Extensions 1000-1019 share one password from `.env`. That is acceptable on
  a dev VM and must be replaced by per-device credentials before any phone
  outside the lab registers.
