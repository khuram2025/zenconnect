# ADR 0002: Phase 1 telephony core on the dev VM

- Status: Accepted (revised 2026-12-02: tenants, RTPEngine, SRTP, WebRTC, topology hiding, PBX features, CDRs)
- Date: 2026-12-02

## Context

Phase 1 of the master plan calls for a carrier-grade SIP edge (Kamailio HA +
RTPEngine), a FreeSWITCH PBX cluster, BYOC trunking, E911 and a WebRTC
softphone, with exit gates such as 500 CPS / 2,000 SRTP legs per edge pair and
a 24-hour soak at 1,000 concurrent calls. Those numbers cannot be measured on a
2 vCPU / 2 GB VM. We still build the complete call path, the security model and
the tenant model here, with a test harness, so later work only scales them out.

## Decision

### Topology

```
phones / browsers ──SIP UDP/TCP 5060, TLS 5061, WSS 8443──▶ Kamailio (edge) ──▶ FreeSWITCH SIP_IP:5070
        │                                                     │  ng 127.0.0.1:2223
        └──────────── RTP/SRTP/DTLS 16384-16584/udp ────────▶ RTPEngine ◀──plain RTP──▶ FreeSWITCH 127.0.0.1:20000-20999
```

- **Kamailio** is the only SIP entry point. FreeSWITCH listens on 5070, which
  ufw does not open, and trusts only the edge (ACL `zen_edge`).
- **RTPEngine** (userspace, Alpine package) has two interfaces: `pub` (LAN
  address, ports 16384-16584, the only RTP range open in ufw) and `priv`
  (127.0.0.1). FreeSWITCH media never leaves loopback. RTPEngine converts
  between what an endpoint speaks and plain RTP for the PBX:
  - UDP/TCP phones: RTP/AVP.
  - TLS phones: SDES-SRTP (RTP/SAVP, AES_CM_128_HMAC_SHA1_80).
  - Browsers over WSS: DTLS-SRTP + ICE (UDP/TLS/RTP/SAVPF, rtcp-mux).
- All containers that carry SIP/RTP use host networking.

### Tenants and authentication

- Tenants live in PostgreSQL (`tenants.sip_domain`). SIP users live in
  `sip_subscribers` with **HA1/HA1b hashes only**, pinned to their tenant's
  domain by a composite foreign key, under row-level security
  (`zen_app` sees its own tenant; the edge role `zen_kamailio` has a read-only
  policy across tenants).
- `deploy/compose/tenants.json` seeds the dev tenants (acme.local,
  globex.local). `provision.py` upserts the DB rows and generates per-extension
  random passwords and voicemail PINs into
  `deploy/compose/secrets/sip-credentials.json` (mode 600, git-ignored).
  `services/pbx-provisioner` renders the FreeSWITCH directory and dial plan
  per tenant from PostgreSQL, with no SIP passwords in FreeSWITCH (ADR 0004).
- The edge authenticates every REGISTER and new request with `auth_db`
  against PostgreSQL. It then:
  - refuses any request whose target domain differs from the caller's domain
    (403, cross-tenant);
  - strips `X-Zen-*` headers from endpoints;
  - bans an IP after 10 wrong passwords in 10 minutes, or for floods (pike)
    and scanner user agents.
- The shared lab password (FreeSWITCH sample users 1000-1019) is gone.

### Registration path and topology hiding

- REGISTERs carry a `Path` header (`add_path_received`), so FreeSWITCH keeps
  `fs_path` and reaches phones back through the edge (MWI, inbound calls).
- `topoh` masks Via/Record-Route/Contact towards endpoints only (an
  `event_route[topoh:msg-outgoing]` skips FreeSWITCH). The edge rewrites the
  product name in SDP `o=`/`s=` lines, and FreeSWITCH's User-Agent is
  `ZenConnect-PBX`. Endpoints never see 127.0.0.1, port 5070 or "FreeSWITCH".

### PBX features (per tenant context, generated)

| Feature | Number |
|---------|--------|
| Extensions | as provisioned (`user/<ext>@<domain>`, via Path) |
| Echo test | 9196 |
| Voicemail check / direct deposit | `*98` / `*99<ext>` (unanswered or unregistered calls also go to voicemail) |
| Conference rooms (tenant-scoped) | 3000-3099 |
| Park / retrieve | `*70` → slot 7001-7099 announced; dial the slot to retrieve |
| Directed pickup | `**<ext>` |
| Blind transfer | SIP REFER from the phone |
| Attended transfer | `*4` during a call, then the 4-digit target; hang up to complete |
| Ring group (all at once) | 6000 (acme: 1001+1002) |
| Hunt group (sequential, 5 s each) | 6001 (acme: 1001 then 1002) |
| Time condition | 6100 (acme: open 09-17 → echo, closed → voicemail 1005); global var `zen_fake_hour` overrides the clock for tests |
| Call recording | calls to extensions with `record_calls` (acme 1003); path stored in the CDR |
| MWI | NOTIFY message-summary to registered phones on new voicemail |

### CDRs

- FreeSWITCH writes every A-leg to `cdrs` (mod_cdr_pg_csv) as role `zen_cdr`.
  That role can only INSERT (RLS policy `pbx_write`). Tenants read only their
  own rows (`tenant_read`).
- Each row carries `tenant_id` (set by the tenant context), `route_tag`
  (time condition / ring group) and `recording_path`.

### Other

- NATS now requires a user/password from `.env`; anonymous clients are refused.
- ufw gains 8443/tcp (WSS). The web phone is served over HTTPS on 8080 (already
  open). Both use the edge's self-signed dev certificate.
- Images:
  - FreeSWITCH 1.10.12 and RTPEngine 12.2 from Alpine 3.22 packages.
  - Kamailio 6.0.5 from Ubuntu 26.04 packages, because Alpine's musl build of
    the `tls` module segfaults.
  - The web phone uses JsSIP 3.10.1, bundled with esbuild on nginx 1.28.

## Deferred (needs larger hardware, carriers or other phases)

- Active-Active Kamailio with keepalived, a FreeSWITCH cluster, and the RTPEngine
  kernel module.
- BYOC trunks, LCR/QBR, STIR/SHAKEN (needs carrier accounts).
- E911 (PIDF-LO location injection, security-desk alert).
- Desk-phone provisioning / ZTP and per-device certificates (Phase 2).
- The 45-flow PBX matrix, 500 CPS / 2,000 legs and the 24-hour soak.
- Weekday rules in time conditions (hours only today), and voicemail-to-email.
- Attended transfer via SIP REFER with Replaces from the phone. FreeSWITCH
  supports it, but the harness tests the `*4` feature-code path, because SIPp
  cannot hold two dialogs in one scenario.

## Consequences

- `tests/phase1_test.sh` exercises all of the above with SIPp, a Python
  SIP-over-TLS + libsrtp client and headless Chromium (25 checks).
- `make up` runs: data plane → migrations (`migrate.sh`) → provisioning
  (`provision.py`) → telephony. Re-run `make provision` after editing
  `tenants.json`; existing passwords are kept.
- RTPEngine's 200-port range (4 ports per call) caps the dev box at about
  45 concurrent relayed calls. The load test uses 40.
