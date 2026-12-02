# device-provisioning

Zero-touch setup and configuration templates for desk phones: Yealink, Poly
and Cisco 7800/8800 with Multiplatform (MPP) firmware. An admin assigns a
phone (MAC, model, extensions, key layout); the phone fetches a config with
its SIP account, keys, network and security settings, registers, and stays
under management (resync, firmware pinning, password rotation).

Go 1.26, one static binary. Ports (ADR 0003): admin API **8094**, phone
HTTPS **8096** (configs with secrets), phone plain HTTP **8097** (secret-free
bootstrap only).

> **Not yet tested on real phones.** Everything below is tested against
> rendered configs, a phone simulator and a real PostgreSQL. Parameter names
> come from the vendors' administrator guides. See
> [What is verified](#what-is-verified-and-what-is-not) before relying on a
> model in production.

## What it does

| Area | What is built |
|------|---------------|
| Model catalog | 18 models: Yealink T33G, T46U, T48U, T54W, T57W; Poly VVX 250/350/450, Edge E350/E450; Cisco 7821, 7841, 7861, 8841, 8845, 8851, 8861, 8865. Per model: lines, programmable keys, pages and columns, expansion modules, supported key types, whether it takes a device certificate. `GET /api/v1/phone-models` feeds the visual key designer in web-admin. |
| Templates | One renderer per vendor (`internal/render`): SIP accounts (domain = tenant SIP domain, outbound proxy = SIP edge), TLS + SRTP by default, codecs, MWI/voicemail, BLF with pickup, park slots, speed dials, DND, intercom, feature codes, XML apps, expansion modules, VLAN, LLDP/CDP, 802.1X EAP-TLS, time zone/NTP, language, wallpaper, firmware pin. Unused accounts and keys are cleared, so removing a key in the designer removes it from the phone. |
| Key validation | Per model: key positions, duplicates, key types the model supports, value formats, labels (no characters that break any vendor format). Errors come as RFC 9457 problem+json with paths like `keys[3].value`. |
| Profiles | Site-wide settings (VLAN, codecs, time zone, firmware pins with staged rollout percentage, vendor overrides). Overrides cannot touch credentials, provisioning, certificates or security parameters. |
| Zero-touch | Site URLs for DHCP option 66 or vendor redirect services; phones that ask are listed as *discovered*. A phone binds only through one of: a one-time activation URL, a zero-touch window the admin opens for that phone, or a vendor factory certificate that names its MAC. |
| Per-device credentials | On binding each phone gets its own provisioning URL, HTTP Basic password, web UI admin password and (Yealink, Poly) a client certificate from the appliance CA bound to tenant + MAC. Later fetches need the password or the certificate. |
| Anti-cloning | Refused and reported (`device.clone_suspected`): wrong credentials, a certificate of another or replaced phone, another phone's URL, a User-Agent MAC or model that does not match. Per-IP failure limit (20 in 10 min → 15 min ban). |
| SIP secrets | Phones need the plain SIP password, the database stores only HA1. The password is sealed (AES-256-GCM) in `sip_device_secrets`; rotation writes HA1/HA1b and the sealed copy in one transaction. |
| Resync | After a change the service publishes `zc.<tid>.pbx.cmd.device_check_sync`; pbx-control sends the SIP NOTIFY. Held while any line of the phone is in a call (from `zc.<tid>.call.*`), sent when the call ends or after 2 hours. |
| Preview | `GET .../config/preview` renders the exact files with every secret masked. |

## How a phone gets its config

```
                    DHCP option 66 / Yealink RPS / activation URL
                                    │
 ┌────────┐  http://host:8097/p/<token>/<mac>.cfg      ┌──────────────────────┐
 │ phone  │ ─────────────────────────────────────────▶ │ bootstrap (no secret)│
 │        │ ◀── trust ca.pem, continue over HTTPS ──── │ CA URL + https URL   │
 │        │  https://host:8096/p/<token>/<mac>.cfg     ├──────────────────────┤
 │        │ ─────────────────────────────────────────▶ │ bind (activation /   │
 │        │ ◀── full config: SIP account, keys, own ── │ window / factory cert)│
 │        │     URL https://host:8096/p/<device>/      │ issue creds + cert   │
 │        │     + Basic password + device cert         ├──────────────────────┤
 │        │  later: own URL + Basic or client cert ──▶ │ authenticate, render │
 └────────┘                                            └──────────────────────┘
```

Files per vendor (relative to `/p/<token>/`):

| Vendor | Asks for | Served |
|--------|----------|--------|
| Yealink | `y0000000000NN.cfg`, `<mac>.cfg` | common file (empty), per-phone config; `certs/<mac>.pem` (device cert + key, authenticated), `ca.pem` |
| Poly | `<mac>.cfg` (or `000000000000.cfg`), then `<mac>-zc.cfg`, `<mac>-directory.xml` | master file (firmware + file list, no secrets), config, speed-dial directory; log/override uploads (PUT) are accepted and dropped |
| Cisco MPP | `$PSN.xml` on first boot, then `$MA.xml` | flat profile; MAC taken from the User-Agent; `Profile_Rule` carries the phone's own URL and credentials |

Only HTTPS answers carry secrets. Plain HTTP serves the bootstrap, `ca.pem`
and firmware. A phone that already trusts the appliance (or a public)
certificate can start directly from the HTTPS URL.

### Setting up zero-touch for a site

1. `POST /api/v1/tenants/{tid}/sites` → `http_url` and `https_url` (shown once).
2. Put `http_url` in DHCP option 66 for the voice VLAN, or `https_url` in the
   vendor redirect service (Yealink RPS, Poly ZTP, Cisco EDOS) for those MACs.
3. Assign each phone (`POST .../devices` with `zero_touch_hours`, e.g. 24),
   or plug phones in first and assign them from `GET .../discovered-phones`,
   then open their window (`POST .../devices/{id}/zero-touch`).
4. Phones bind on first contact inside the window; after that only their own
   URL and credentials work.

For a single phone, `POST .../devices/{id}/activation` returns a one-time URL
to type into the phone's web UI (Auto Provision → Server URL).

DHCP option 66 over plain HTTP can be redirected by anyone who controls the
network. That only lets them hijack the bootstrap, not read secrets, and a
phone that is already bound has DHCP/PnP provisioning turned off. For
hostile networks, use the activation URL or a vendor redirect service with
a publicly trusted certificate on 8096 (`PROV_TLS_CERT_FILE`).

## Integration contracts

**Telephony (VM build).** Reads `tenants.sip_domain` and `sip_subscribers`
(role `zen_provision`, RLS per transaction). Writes only `ha1`/`ha1b` on
rotation. Migration `007_device_provisioning.sql` owns `sip_device_secrets`
and the `prov_*` tables. Sealed SIP secret layout, so provision.py can write
the same bytes: AES-256-GCM with key `PROVISION_SECRET_KEY` (base64, 32 bytes),
12-byte random nonce, additional data
`zc-sip-secret/v1|<tenant_id>|<subscriber_id>|<key_id>`.

**pbx-control.** Consumes `zc.<tid>.pbx.cmd.device_check_sync` (JetStream
stream `ZC_PBX`) and sends a SIP NOTIFY to the phone's registered contact:

```json
{"device_id": "…", "mac": "805ec0aabbcc", "vendor": "yealink",
 "extension": "1001", "sip_domain": "acme.local", "event": "check-sync;reboot=false"}
```

`event` is the value of the NOTIFY `Event:` header (`resync` for Cisco).
This service reads `data.call_id` and `data.extensions` from
`zc.<tid>.call.started|answered|ended`.

**web-admin.** Calls the API through its BFF with `aud: device-provisioning`.
The "Reset SIP password" button calls
`POST /api/v1/tenants/{tid}/extensions/{ext}/sip-secret/rotate` for every
extension, so the sealed copy never goes stale.

Events (`zc.<tid>.pbx.…`, none carry a secret): `device.created`,
`device.updated`, `device.deleted`, `device.activation_issued`,
`device.bound`, `device.provisioned`, `device.discovered`,
`device.bind_refused`, `device.clone_suspected`, `device.config_failed`,
`device.admin_password_revealed`, `extension.secret_rotated`, and the command
`cmd.device_check_sync`.

## Running

```sh
cp .env.example .env   # then set real values (deploy/compose/.env has PROVISION_*)
go run ./cmd/device-provisioning
```

On first start the service creates the appliance provisioning CA (RSA-2048,
10 years; key sealed in `prov_ca`). Phone-facing ports must be opened on the
LAN (`ufw allow 8096/tcp`, `ufw allow 8097/tcp`); the admin port stays
internal.

`PROVISION_SECRET_KEY` protects every stored SIP password, phone credential
and the CA key. Back it up with `.env`. To rotate it, set the new key as
`PROVISION_SECRET_KEY`/`_KEY_ID` and the old one in
`PROVISION_SECRET_KEYS_OLD=k1:<base64>`; old rows stay readable and new rows
use the new key.

### Simulated phones

```sh
go run ./cmd/phone-sim -vendor yealink -model T54W -mac 805ec0aabbcc \
  -url http://<host>:8097/p/<token>/ -resync 1
go run ./cmd/phone-sim -vendor poly -model VVX_450 -mac 0004f2aabbcc -ca ca.pem -url https://<host>:8096/p/<token>/
go run ./cmd/phone-sim -vendor cisco -model 8845 -mac 00562b043615 -ca ca.pem -url https://<host>:8096/p/<token>/
```

It sends the vendor's User-Agent, asks for the files in the vendor's order,
retries with Basic credentials on 401, trusts the CA the config names,
presents its device certificate, and prints the SIP account it ended up with.

## Tests

```sh
eval "$(scripts/test-db.sh start)"   # throwaway PostgreSQL with initdb + all migrations
go test -race ./...
scripts/test-db.sh stop
```

- `internal/render`: golden files for one model per vendor
  (`testdata/golden/`; review diffs with `go test ./internal/render -update`),
  parsed back as key=value / XML and checked parameter by parameter;
  bootstrap files carry no secret; newline injection; protected overrides;
  masking; staged rollout distribution.
- `internal/server` (needs the database): full flows over real HTTPS with the
  simulator: Yealink activation via HTTP bootstrap → HTTPS → bind → device
  certificate → resync by certificate and by password; Poly zero-touch window;
  Cisco refused, then bound by a factory certificate; discovered phones;
  clone attempts; site revocation; profile + firmware pin + upgrade status;
  password rotation held during a call and released when it ends; the phone's
  password matches the HA1 that Kamailio checks; RLS (no tenant = no rows,
  no cross-tenant secret or HA1 writes); disable, reset and delete; the
  failure limiter.

## What is verified and what is not

Verified here: the service logic, security checks, database schema and RLS,
events, that every generated file parses in its format, and that the
password a phone receives authenticates against the HA1 the SIP edge uses.

**Not verified without hardware** (every catalog entry has `verified: false`):

- That each parameter name and value is accepted by real firmware.
  Least certain: Poly `device.prov.serverType` value, `voice.codecPref.OPUS`,
  custom device certificate parameters; Cisco `[--uid --pwd]` in
  `Profile_Rule`, `Secure_Call_Option_n_`, `Unit_n_Key_n_` for the KEM;
  Yealink `static.security.dev_cert`, `features.call_park.*`, 802.1X mode
  codes.
- Key counts and layouts per model (from datasheets).
- Real User-Agent strings and file request order across firmware versions.
- That phones accept the appliance CA (RSA-2048) and the HTTPS listener's
  certificate, and present our device certificate or their factory
  certificate when asked. Vendor manufacturing CAs are not included; put
  them in `PROV_VENDOR_CA_DIR`.
- That pbx-control's NOTIFY makes each vendor re-read without a reboot.
- Firmware upgrade over HTTPS on a 20-phone batch (Phase 1.5 exit test).
- BLF on park slots needs presence for park slots from FreeSWITCH.

Suggested first hardware check, per vendor: one phone, activation URL,
`phone-sim` output side by side with the phone's own provisioning log, then a
call, BLF, park, a password rotation and a firmware pin.

## Not built yet

- Vendor redirect APIs (Yealink RPS, Poly ZTP, Cisco EDOS): URLs are made
  here, uploading MACs to the vendor portal is manual for now.
- SCEP/ACME enrolment (keys are generated by the appliance and delivered in
  the HTTPS config; Cisco uses its factory certificate).
- Grandstream, Fanvil, Snom, Avaya J-series, DECT and ATAs (Phase 2).
- Certificate revocation list for 802.1X (re-activation issues a new
  certificate and the old serial is no longer accepted here).
