# Dedicated carrier interface for SIP trunks

Status: for review and lab tests only. Nothing here is enabled by default, and nothing in this document
should be applied to a production or customer host without that host's own change approval.

Some carriers hand over SIP on a private link instead of the Internet: a second network interface on the
appliance with its own small subnet (often a /30), static routes to the carrier's SIP servers, and no
default route. This feature lets one or more trunks use that link for **everything**: REGISTER, calls,
OPTIONS checks and RTP. Phones stay on `SIP_IP` (the private overlay), Internet access stays on the
default route (NAT).

```
 phones / overlay ── SIP_IP 10.20.0.10 ─┐                         ┌── Internet (default route, NAT)
                                        │  ZenConnect appliance   │
 carrier /30 ─── 100.64.50.2 (eth1) ────┘  edge + RTPEngine       │
   100.64.50.1 = carrier router            ▲
   registrar A records 198.51.100.10/.11   └ only these peers, only on eth1, no DNS
```

(All addresses in this document are documentation/shared ranges used by the synthetic lab.)

## What changes

| Piece | With the feature off (default) | With it on |
|-------|-------------------------------|-----------|
| Kamailio edge | listens on `SIP_IP` only, exactly as before | also listens on each carrier address (UDP 5060 by default; TCP 5060 / TLS 5061 only if `ZC_CARRIER_TRANSPORTS` names them) |
| RTPEngine | `pub` (SIP_IP) and `priv` (loopback) | plus `car-<address>` per carrier address |
| Trunk without `local_bind` | unchanged | unchanged |
| Trunk with `local_bind` | never used: no gateway, no REGISTER, no edge rows; a stray message is refused `503` | signalling and RTP only from `local_bind`, to its static peers |

A bound trunk, on the carrier interface:

- **Signalling** leaves from `local_bind` (forced send socket). If the edge has no such socket the request
  is refused (`503 Carrier interface not available`), never sent from another address.
- **Contact, Via, Record-Route and SDP** (`c=` and `o=`) name `local_bind`. Topology hiding masks with
  the address of the socket a message leaves on, so the carrier never sees `SIP_IP`, loopback or
  FreeSWITCH's addresses. REGISTER, which topology hiding does not touch, has FreeSWITCH's Via removed on
  the way out and put back on the replies. (Known, not new: on an outbound INVITE the SDP `o=` user and
  `s=` line still say `FreeSWITCH`, for every trunk, because the edge's SDP clean-up cannot edit an INVITE
  that already has a Record-Route. Addresses are not affected. Follow-up.)
- **No DNS.** The trunk's `host` (or `sip_domain`) stays the name in the Request-URI, To/From and the TLS
  SNI, but is never resolved: requests go to `peer_addresses` (the registrar's A records, entered
  statically), first one first, the next one when a peer does not answer at all (timeout or connection
  failure; any SIP reply is final). Bound trunks cannot have an `outbound_proxy` (a name).
- **Inbound** on a carrier address is accepted only from the peers (and `inbound_cidrs`, /24 or narrower)
  of an **enabled** trunk bound to **that** address. UDP peers are pinned to the trunk's port. Everything
  else (scanners, the carrier's router, a disabled trunk's peers, REGISTERs) is dropped **without any
  answer**, logged once a minute per source as `ZEN-CARRIER-DROP`. A bound trunk's peer is never taken for
  a carrier on the phone side.
- **Media**: an offer from the carrier whose `c=` address is not in the trunk's `media_cidrs` (default:
  the peers) is refused `488`; an answer like that is dropped (`ZEN-CARRIER-MEDIA`). Ask the carrier for
  its media networks; they need routes too (below).
- **Disabled bound trunks** generate no traffic and no DNS lookups: no gateway (so no REGISTER), no edge
  rows, and the trunk check ("Check now") sends nothing. The provisioner also stops looking up the host
  names of unbound disabled trunks; an IP-literal host is still recognised and refused `403` as before,
  a host name is now challenged like any unknown source. "Check now" on an unbound trunk is unchanged.

## Data (migration 050)

`sip_trunks` gains three columns, all empty by default:

| Column | Meaning | Rules |
|--------|---------|-------|
| `local_bind inet` | the carrier interface address for this trunk | single IPv4, not loopback/0/multicast |
| `peer_addresses inet[]` | the carrier's SIP servers as static IPv4 addresses, in order | 1–4, distinct, required with `local_bind`, not allowed without it |
| `media_cidrs cidr[]` | networks the carrier sends media from; empty = the peers | IPv4, /24 or narrower, at most 8 |

With `local_bind` set: `public_address` and `outbound_proxy` must be NULL and `inbound_cidrs` must be /24
or narrower (no `0.0.0.0/0`). `kamailio_trunk_address` gets a second group: `grp 2` = media networks.
The console does not edit these columns yet (follow-up); for a lab, set them in SQL:

```sql
UPDATE sip_trunks
   SET local_bind = '100.64.50.2', peer_addresses = ARRAY['198.51.100.10', '198.51.100.11']::inet[],
       media_cidrs = ARRAY['198.51.100.0/26']::cidr[]          -- if the carrier says so
 WHERE id = '<trunk id>';
-- then publish zc.<tenant>.pbx.trunk.updated {"trunk_id": "<trunk id>"} (or wait for the 60 s resync)
```

## Enabling it (opt-in)

1. Configure the host network (next section). Do this only on a lab host or with change approval.
2. In `deploy/compose/.env`: `ZC_CARRIER_IPS=100.64.50.2` (comma-separated if more than one), and
   optionally `ZC_CARRIER_TRANSPORTS=udp` (`udp`, `tcp`, `tls`; open only what the carrier uses).
3. Start with the overlay:
   `docker compose -f deploy/compose/docker-compose.yml -f deploy/compose/carrier-interface.yml up -d kamailio rtpengine pbx-provisioner`.
4. Bind a trunk (SQL above). Activating the trunk is a separate, deliberate step.

If an address in `ZC_CARRIER_IPS` is not configured on the host, Kamailio and RTPEngine log an error,
skip it and keep serving phones; trunks bound to it are refused `503`. The provisioner marks a trunk
whose `local_bind` is not in `ZC_CARRIER_IPS` as `failed: local address … is not a carrier interface on
this appliance` and renders nothing for it.

## Host network (example for review, not applied by anything in this repo)

Assumptions: carrier link on `eth1`, appliance `100.64.50.2/30`, carrier router `100.64.50.1`,
registrars `198.51.100.10` and `198.51.100.11`, carrier media `198.51.100.0/26`.

**netplan** (no default route, no DNS on this interface, explicit routes only):

```yaml
network:
  version: 2
  ethernets:
    eth1:
      dhcp4: false
      dhcp6: false
      accept-ra: false
      link-local: []
      addresses: [100.64.50.2/30]
      # no nameservers, no gateway4/default route
      routes:
        - {to: 198.51.100.10/32, via: 100.64.50.1}
        - {to: 198.51.100.11/32, via: 100.64.50.1}
        - {to: 198.51.100.0/26,  via: 100.64.50.1}      # carrier media, if any
        # policy table: traffic FROM the carrier address can only use carrier routes
        - {to: 198.51.100.10/32, via: 100.64.50.1, table: 150}
        - {to: 198.51.100.11/32, via: 100.64.50.1, table: 150}
        - {to: 198.51.100.0/26,  via: 100.64.50.1, table: 150}
        - {to: 100.64.50.0/30, scope: link, table: 150}
        - {to: 0.0.0.0/0, type: unreachable, table: 150}
      routing-policy:
        - {from: 100.64.50.2, table: 150, priority: 1000}
```

The policy table is what makes the setup fail closed: anything the appliance tries to send **from** the
carrier address to an address without a carrier route (a media address the carrier did not announce, a
mistyped peer) gets "unreachable" locally instead of leaking out of the default route with a carrier
source address. The lab checks exactly this.

Also: `net.ipv4.ip_forward=0` (the appliance never routes between the overlay, the Internet and the
carrier); `rp_filter` strict (1) on `eth1` is fine with these routes.

**nftables** (only the carrier-facing part; keep the existing `ufw`/nftables rules for `SIP_IP`):

```nft
table inet zc_carrier {
  set peers       { type ipv4_addr; elements = { 198.51.100.10, 198.51.100.11 } }
  set media_nets  { type ipv4_addr; flags interval; elements = { 198.51.100.0/26, 198.51.100.10, 198.51.100.11 } }

  chain input {
    type filter hook input priority 0; policy accept;
    iifname "eth1" ct state established,related accept
    iifname "eth1" ip saddr @peers udp dport 5060 accept               # tcp 5060 / tcp 5061 only if enabled
    iifname "eth1" ip saddr @media_nets udp dport 16384-16584 accept    # RTPEngine port range
    iifname "eth1" icmp type { echo-reply, destination-unreachable, time-exceeded } accept
    iifname "eth1" counter drop                                         # nothing else, no rejects
  }
  chain output {
    type filter hook output priority 0; policy accept;
    oifname "eth1" ip daddr @peers udp dport 5060 accept
    oifname "eth1" ip daddr @media_nets udp accept
    oifname "eth1" ct state established,related accept
    oifname "eth1" counter drop
    ip saddr 100.64.50.2 oifname != "eth1" counter drop                 # carrier address never elsewhere
  }
  chain forward {
    type filter hook forward priority 0; policy accept;
    iifname "eth1" counter drop
    oifname "eth1" counter drop
  }
}
```

**DNS**: nothing on the carrier link. Do not give `eth1` nameservers (netplan above), keep
`systemd-resolved` from using it (`resolvectl dns eth1` must be empty), and keep the carrier's names out
of the appliance's DNS path: bound trunks never resolve them. Static peers are the "two A records".

## Checking it

- `kamcmd permissions.addressDump`: grp 1 rows `<trunk>@100.64.50.2` for the peers; grp 2 media rows.
- `ss -lnup | grep 100.64.50.2`: only the listeners asked for (Kamailio 5060, RTPEngine ports in calls).
- `tcpdump -ni eth1 port 53` stays empty; `tcpdump -ni eth1 not host 198.51.100.10 and not host 198.51.100.11 and not arp` shows no traffic from the appliance.
- Kamailio log: `ZEN-CARRIER-DROP` (strangers), `ZEN-CARRIER-NEXT` (peer failover), `ZEN-CARRIER-MEDIA`, `ZEN-CARRIER-OUT` (refused sends).

## Synthetic lab

`bash tests/carrier-lab/run.sh` builds a three-network lab out of Docker containers (all `--internal`,
documentation addresses, no DNS server, no real carrier): the appliance namespace (Postgres with every
migration, the repository's Kamailio config and entrypoint, RTPEngine with the repository's entrypoint,
and SIPp standing in for FreeSWITCH on `SIP_IP:5070`), a carrier router, two registrars, a stranger and a
phone. It runs the real pbx-provisioner trunk code to fill the edge table. Checks: database rules,
feature off (no listener, bound trunk refused, phones unchanged), feature on (listeners, provisioning
without DNS, REGISTER from the carrier address with no inside address, failover to the second
registrar, outbound and inbound calls with Contact/Via/Record-Route/SDP on the carrier address and RTP
both ways through it, media allowlist, strangers and disabled trunks dropped silently, phones
unchanged, the policy table, a full packet capture with zero DNS packets and nothing leaking between
the sides, TCP listener, a carrier address missing on the host). Unit tests:
`services/pbx-provisioner/tests/test_carrier_interface.py`.

Not covered by the lab: a real FreeSWITCH (its gateway is emulated with the exact Contact parameters
the provisioner renders; the real gateway still has to be checked on the dev VM for DNS silence, e.g.
`tcpdump port 53` while a bound gateway registers), TCP/TLS call flows on the carrier link, the
console, real carrier equipment.
