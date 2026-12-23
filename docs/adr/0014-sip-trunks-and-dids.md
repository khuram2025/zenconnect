# ADR 0014: SIP trunks and DID numbers

- Status: Proposed
- Date: 2026-12-03
- Owners: `web-admin` (configuration and screens), `pbx-provisioner` (FreeSWITCH config),
  `pbx-control` (trunk health)
- Builds on: ADR 0002 (telephony core), ADR 0003 (subjects, envelope, data rules),
  ADR 0004 (PBX events), migration 008 (`zen_pbx_provisioner`)

## Context

An on-site appliance needs to reach the phone network through the customer's carrier. Each
tenant brings one or more SIP trunks, often with digest registration, sometimes IP-authenticated.
Inbound numbers (DIDs) on those trunks have to ring an extension, a queue, an IVR flow or a
voicemail box. Administrators set this up in the web console; the PBX applies it.

## Decision

### 1. Data (migration `014_sip_trunks.sql`)

| Table | Holds | App (`zen_app`) | Provisioner (`zen_pbx_provisioner`) |
|-------|-------|-----------------|--------------------------------------|
| `sip_trunks` | host, port, transport, auth mode, username, `register`, `inbound_cidrs`, codecs, caller-ID mode and number, default-outbound flag, outbound prefix, channel limit, enabled | read/write, own tenant | read, all tenants |
| `sip_trunk_secrets` | the trunk password | **no access**; write through `set_trunk_secret()` | read, all tenants |
| `did_numbers` | E.164 number (unique on the appliance), optional trunk, target type and value, enabled | read/write, own tenant | read, all tenants |
| `sip_trunk_status` | last known state (`up`, `down`, `registering`, `failed`, `unknown`) and error | read, own tenant | read/write |

Every table has `tenant_id` and FORCE row-level security on `app.tenant_id`, like the rest of
the schema. The provisioner reads across tenants through `FOR SELECT ... USING (true)` policies,
the same way 008 lets it read subscribers.

Rules enforced in the database:

- `auth_mode = 'register'` needs a `username`; `auth_mode = 'ip'` cannot `register` and needs at
  least one `inbound_cidrs` entry (calls from any other address are refused).
- `caller_id_mode = 'trunk_number'` needs `caller_id_number`.
- At most one `is_default_outbound` trunk per tenant; `outbound_prefix` is unique per tenant.
- A DID belongs to one tenant on the whole appliance (`e164` is globally unique).
- Deleting a trunk deletes its secret and status; its DIDs stay, with `trunk_id` set to NULL
  (they then arrive on any of the tenant's trunks).

### 2. Secrets

The app role never reads a trunk password back. `set_trunk_secret(trunk_id, password, actor)`
(SECURITY DEFINER, owned by `zen_definer`) checks that the trunk belongs to `app.tenant_id`,
sets the password, or clears it when the password is NULL or empty, and writes an audit row
(`trunk.secret_set` or `trunk.secret_cleared`) without the value. `sip_trunks_with_secret()`
lists which trunks have one, so forms can say "Saved". FreeSWITCH needs the plain password for
digest authentication, so only the provisioner can select it, the same as the subscriber HA1
boundary. Since migration 168 it can be stored encrypted: web-admin seals it before
`set_trunk_secret()` and the provisioner opens it (ADR 0167).

### 3. Events (subject `zc.<tenant_id>.pbx.<entity>.<event>`, CloudEvents envelope, ADR 0003)

| Subject | Publisher | Data |
|---------|-----------|------|
| `pbx.trunk.created`, `pbx.trunk.updated`, `pbx.trunk.deleted` | web-admin | `{trunk_id}` |
| `pbx.did.created`, `pbx.did.updated`, `pbx.did.deleted` | web-admin | `{did_id, e164}` |
| `pbx.trunk.status` | pbx-control | `{trunk_id, state, last_error}` |

Configuration events carry ids only, never secrets: the provisioner rereads the rows and
re-renders. Setting a secret also publishes `pbx.trunk.updated`. The existing `ZC_PBX` stream
covers these subjects. pbx-control writes `sip_trunk_status` next to each status event, so the
console can show health without waiting for the next event.

### 4. How the PBX uses it (pbx-provisioner, pbx-control)

- **Outbound**: if a dialled number starts with a trunk's `outbound_prefix`, that trunk is used
  and the prefix is stripped; otherwise the tenant's default outbound trunk. With no match and no
  default, the call fails with a clear cause. Disabled trunks are skipped. `max_channels` caps
  concurrent calls on the trunk.
- **Caller ID**: `extension` sends the caller's extension number, `trunk_number` sends
  `caller_id_number`, and `passthrough` keeps what the call already carries (the dialer's
  campaign caller ID, for example).
- **Inbound**: the called number is normalised to E.164 and looked up in `did_numbers`; an
  enabled match routes to its target (extension, queue number, IVR flow id, or voicemail box). A
  number that matches no DID gets the tenant's "number not in service" treatment.

### 5. Console

web-admin owns the REST API and screens (`/api/v1/tenants/{tid}/trunks`, `/dids`) and writes the
tables directly under RLS as `zen_app`, like extensions. Tenant admins edit; supervisors read.

## Consequences

- Trunk and DID changes reach the PBX through events plus a re-read; there is no shared
  configuration file.
- A carrier password can be replaced or cleared but never shown again, not even to tenant admins.
- Global DID uniqueness means a number can't be configured for two tenants by mistake; the
  console reports "already in use" without saying which tenant holds it.

## Addendum (migration 020): dialling rules, emergency calls, failover

- **Dialling rules** (`tenant_dialing`, one row per tenant): country code, national prefix (default `0`),
  international prefix (default `00`), emergency numbers, emergency trunk and emergency caller ID.
  A change is announced as `zc.<tid>.pbx.dialing.updated {tenant_id}`; the provisioner resyncs.
- **Emergency numbers** (NULL = country defaults: 971 -> 999, 998, 997, 112; otherwise 112, 911) are the
  first rule of every tenant context, so phones, browsers and IVR transfers all reach them. They are not
  subject to `max_channels` or dial prefixes. Trunks are tried in this order: the emergency trunk, the
  default trunk, then every other enabled trunk; a gateway that is down fails at once.
  Caller ID: `emergency_caller_id`, else the extension's DID, else the trunk's number.
  pbx-control publishes `zc.<tid>.call.emergency {call_id, extension, number, trunk_id}` when the call
  starts. `trunk_id` is the first trunk tried. Without any trunk the caller hears a message and an error
  is logged; the call never ends in a silent 404.
- **Outgoing numbers** are normalised to E.164 before they reach the carrier: `+...`, `00...` -> `+...`,
  national `0...` -> `+<cc>...`, `<cc>...` -> `+...`. A prefix trunk matches the prefix on what was
  dialled, then normalises the rest. A local number without the area code (7-10 digits) is refused
  with `484 Address Incomplete`.
- **Caller ID**: the display name is the trunk's `caller_id_name`, or none; it is never the extension.
  `extension` mode sends the extension's DID: the one marked `use_as_caller_id`, else the only enabled
  DID that rings it, else the trunk's number. `passthrough` leaves forwarded outside callers unchanged
  and treats the tenant's own extensions like `extension` mode.
- **Failover**: after the primary trunk (prefix or default), trunks with a `failover_order` are tried in
  order on 5xx, 408, 480, a down gateway or a timeout. Busy (486), 404, 403/603, 484 and 410 are final.
  A primary trunk at `max_channels` sends the call to its failover trunks; without failover trunks the
  call is refused with 503.
- **Inbound**: the DID is looked for in the request URI, then the To user, then the first Diversion. The
  edge copies the Diversion number into `X-Zen-Diversion`. Each place accepts `+cc...`, `cc...`,
  `00cc...`, national `0...` and the bare national number. The caller's number is normalised to E.164;
  `anonymous` and names are kept. The answering phone gets `X-Zen-DID` and `P-Called-Party-ID`. When the
  caller sends no name, the display name becomes `<caller> (<DID label or number>)`. `call.started` and
  `call.answered` carry `did`.
- **Transport and registration through the edge**: FreeSWITCH always talks UDP to the edge
  (`register-proxy` and `outbound-proxy`). The trunk's transport is a parameter of the carrier URI,
  `;transport=tcp|tls`, so the edge reaches the carrier over UDP, TCP or TLS. The edge rewrites a trunk
  REGISTER's Contact to itself: `SIP_IP:5060`, or `5061` for TLS. The carrier's calls therefore arrive
  at the edge, which recognises them by source address (any source port for TCP/TLS). The user and the
  `gw` parameter are kept. FreeSWITCH's :5070 is never published to a carrier.
- **Trunk status texts**: `cannot resolve host <h>`, `no response from carrier (timeout)`,
  `TLS connection failed: ...` and `carrier not reachable (gateway down)`. A (re)loaded registering
  trunk shows `registering` until FreeSWITCH reports it up or failed.
- **Call events**: an extension calling out through a trunk is `direction: outbound`, with
  `answered_by_extension` set to the caller once the far end answers. DID calls answered directly or
  through a ring group set `answered_by_extension`.

## Addendum (migration 050): dedicated carrier interface

- A trunk may be bound to a local carrier interface address (`sip_trunks.local_bind`) with static carrier
  server addresses (`peer_addresses`, used instead of DNS) and optional `media_cidrs`. Its signalling and
  RTP then use only that address; Contact, Via, Record-Route and SDP name it. Off by default: the appliance
  lists its carrier addresses in `ZC_CARRIER_IPS` (overlay `deploy/compose/carrier-interface.yml`); a trunk
  bound to any other address is not used at all. Gateways carry two more edge options: `zb` (local
  address) and `za` (further peers, `~`-separated); `zh` is then always the first peer's address.
- The edge accepts traffic on a carrier address only from the peers of an enabled trunk bound to it and
  drops everything else without an answer. `kamailio_trunk_address.tag` gains `@<local address>` for such
  trunks; `grp 2` rows hold their media networks.
- A disabled bound trunk gets no traffic at all: no gateway, no edge rows, and the trunk check sends
  nothing. The provisioner no longer looks up any disabled trunk's host name in DNS (an IP-literal host is
  still refused 403 at the edge; a host name now gets the phone challenge like any unknown source).
  Details, host routing/firewall examples and the lab: [docs/carrier-interface.md](../carrier-interface.md).
