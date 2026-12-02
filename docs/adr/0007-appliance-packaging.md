# ADR 0007: Appliance packaging, signed offline updates, rollback, backup and restore

- Status: Accepted
- Date: 2026-12-02

## Context

ZenConnect ships first as an on-site appliance (decided 2026-12-02). The plan's Phase 1
exit criteria for packaging are: every release ships as a signed appliance build; updates
work offline and roll back automatically ("an update with a deliberately corrupted package
rolls back automatically with no configuration loss"); and "a backup restores onto new
hardware in under 2 hours".

ADR 0001 makes K3s the production orchestrator, but no service has Kubernetes manifests yet,
while the Docker Compose stack in `deploy/compose/` runs the whole Phase 1 telephony core.
Packaging has to start working now, on what exists, without blocking the move to K3s.

## Decision

1. **One tool, `zenctl`** (`deploy/appliance/zenctl`, Go, single static binary) does every
   appliance operation: `install`, `update`, `recover`, `start`/`stop`, `status`, `backup`,
   `restore`, plus `keygen`, `bundle` and `verify` for release engineering. It talks to the
   stack only through a small runtime interface. The first runtime drives Docker Compose; a
   K3s runtime replaces it later without changing the bundle format, signing, update states
   or backup format.

2. **Release bundle** (`zenconnect-<version>.zcb`): a gzip tar whose first two entries are
   `manifest.json` (version, minimum version it can update from, git commit, SHA-256 and size
   of every other file) and `manifest.sig` (Ed25519 over the manifest's exact bytes). Then
   `stack/` (the compose project plus `appliance.json` and a generated
   `docker-compose.appliance.yml`), `images/images.tar` (`docker save` of every service image,
   retagged `zenconnect-appliance/<service>:<version>`) and `bin/zenctl`. Install and update
   need no network: nothing is pulled or built on the appliance.

3. **Trust**: `zenctl` trusts public keys compiled into it (`deploy/appliance/zenctl/keys/*.pub`)
   and `*.pub` files in `/opt/zenconnect/keys/`. A bundle is refused unless its signature
   verifies against a trusted key and every file matches the signed manifest. Links, unknown,
   missing, duplicate or oversized entries and unsafe paths are refused. Verification happens
   before anything on the appliance changes. Private signing keys never enter the repository
   or a bundle.

4. **Stack contract** (`stack/appliance.json`): the compose project name and files, the site
   files and directories that belong to the customer and survive updates (`.env`,
   `tenants.json`, `secrets/` with SIP credentials and service keys, `certs/` with the install's
   own CA), generated paths to keep, first-install hooks (`gen-env.sh`), the start sequence
   (data plane, `migrate.sh`, `provision.py`, `certs.sh`, appliance hooks, everything), extra
   health checks, the database service and volume, the data volumes to back up, and the `.env`
   keys that hold the host's address (`SIP_IP`). The telephony build's scripts are used
   unchanged. Where one needs a toolchain or source tree (`acd-dev-keys.sh` builds a Go tool),
   an appliance hook in `stack/hooks/` does the same with a binary built into the bundle.

5. **Update** = verify, load images, full backup, then switch: stop the old release, put the
   new release's files in the stack directory (site files untouched), run the start sequence,
   which waits for every container's health check, then the health hooks. Any failure
   triggers rollback: stop, put the previous release's files back, restore the pre-update
   backup (configuration, volumes, database, so migrations are undone too) and start the
   previous release. Progress is recorded in `state.json` before each risky step, so after a
   crash or power cut `zenctl recover` (run at boot by `zenconnect.service`) rolls back an
   unfinished update. Downgrades need `--allow-downgrade`; `min_from_version` stops skipping
   required intermediate releases.

6. **Backup** (`*.zcbackup`): site files, `pg_dumpall --roles-only --no-role-passwords`,
   `pg_dump -Fc`, and a tar of each data volume, with a SHA-256 manifest. Backups an operator
   takes are encrypted with a passphrase (age, scrypt) unless `--no-encrypt` is given, because
   they hold every password and key on the box. Automatic pre-update backups stay on the
   appliance (`/opt/zenconnect/backups`, mode 600, newest three kept).

7. **Restore** onto new hardware: `zenctl install` of the same or a newer bundle, then
   `zenctl restore`. Address keys that are not an address of the new host are replaced with
   its primary IPv4 (or `--set SIP_IP=...`). The newer release's migrations run on top of
   the restored database.

## Consequences

- Phase 1's packaging exit test runs in CI on every change to `deploy/` or `tests/`
  (`.github/workflows/appliance.yml`): a corrupted update is refused with nothing changed, a
  release that deletes data and never becomes healthy rolls back with the data and settings
  intact, an update killed mid-way is rolled back by `recover`, and an encrypted backup
  restores onto a wiped host. The real stack is packaged, installed, checked, backed up and
  restored on a runner.
- Updates stop calls for the length of the switch (about a minute on the dev stack).
  Zero-downtime upgrades need the 3-node cluster and are out of scope here.
- Volumes are copied while services run; PostgreSQL is consistent through `pg_dump`, while
  recordings or voicemail written during the backup may be partial.
- Still to do: the OS image (ISO and VM images with Docker and `zenctl` preinstalled,
  hardened), the production release key and a release workflow that signs with it, image
  signing (Cosign) and SBOMs, licence activation, and the K3s runtime.
