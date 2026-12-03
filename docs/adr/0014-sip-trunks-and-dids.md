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
digest authentication, so it is stored as-is and protected by access control (only the
provisioner can select it), the same as the subscriber HA1 boundary. Disk encryption on the
appliance covers it at rest.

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
