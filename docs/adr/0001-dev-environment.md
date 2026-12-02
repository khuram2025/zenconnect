# ADR 0001: Development environment uses Docker Compose; production appliance uses K3s

- Status: Accepted
- Date: 2026-12-02

## Context

ZenConnect ships as an on-site appliance: an IP-PBX plus AI contact center
that must run inside a customer's network. Production will need orchestration
(rolling upgrades, self-healing, per-service resource control), and we expect
to use Kubernetes for that.

The current development VM is small: 2 vCPU, 2 GB RAM, 24 GB disk
(Ubuntu 26.04 LTS). A single-node K3s control plane (API server, kine/etcd,
scheduler, controller manager, CoreDNS, Traefik, metrics-server) needs roughly
500-800 MB of RAM before any workload runs. Adding PostgreSQL, Valkey and NATS,
and later FreeSWITCH and Kamailio (real-time media with tight latency needs),
would not fit in 2 GB without constant swapping, which would make SIP/RTP
behaviour on the dev box unrepresentative and slow.

## Decision

1. **Development** uses **Docker Compose** (`deploy/compose/`). Each service
   has an explicit memory limit; the Phase 0 data plane (PostgreSQL 17,
   Valkey 8, NATS 2 with JetStream) is capped at ~0.9 GB in total, leaving
   headroom for the OS and for telephony in Phase 1. A 2 GB swap file guards
   against OOM, with `vm.swappiness=10` so it is used only under pressure.
2. **Production** is a **hardened Linux appliance image running K3s** on
   larger reference hardware (sized in a later ADR). Compose files are not a
   production artifact; Helm charts / K3s manifests will be generated from the
   same service definitions when the appliance image is built.
3. **Telephony arrives in Phase 1.** FreeSWITCH (media, IVR, conferencing) and
   Kamailio (SIP edge, registrar, load balancing) are not part of Phase 0.
   The host firewall already opens the ports they will use: 5060/udp+tcp
   (SIP), 5061/tcp (SIP-TLS) and 16384-16584/udp (RTP), plus 8080/tcp for the
   future web UI.

## Consequences

- Fast inner loop and low memory use on the dev VM; anyone can run the stack
  with `make up`.
- Dev and prod orchestration differ, so some behaviours (service discovery,
  rolling updates, network policies, resource enforcement) can only be
  validated on K3s reference hardware. A K3s staging target must exist before
  the first appliance release.
- Services must stay orchestration-agnostic: configuration via environment
  variables, health endpoints for liveness/readiness, no reliance on Compose
  container names beyond the dev stack.
- Docker-published ports bypass `ufw`; dev data stores therefore bind to
  `127.0.0.1` only.
