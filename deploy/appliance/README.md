# ZenConnect appliance packaging

`zenctl` installs ZenConnect on an appliance from a signed bundle, updates it with automatic
rollback, and backs it up and restores it, all without internet access. Design and reasons:
[ADR 0007](../../docs/adr/0007-appliance-packaging.md).

| Path | What |
|------|------|
| `zenctl/` | the tool (Go, one static binary) |
| `zenctl/keys/` | release public keys compiled into `zenctl` (public keys only) |
| `stack/appliance.json` | how `zenctl` runs the stack in `deploy/compose/` |
| `stack/hooks/` | appliance-only start steps, shipped as `stack/appliance-hooks/` (`build.sh` builds their binaries and is not shipped) |
| `build-bundle.sh` | builds a signed bundle from `deploy/compose/` |
| `systemd/zenconnect.service` | boot unit: recover an interrupted update, then start |
| `test/e2e.sh` | install, update, rollback, power-loss recovery, backup, restore on a small test stack |
| `test/real-stack.sh` | packages the real stack, installs it, runs the phase checks, backs up, wipes, restores, checks again |

## Appliance host

Linux with Docker Engine and the Compose v2 plugin, `python3`, `bash`, `openssl`, `jq` and `iproute2`
(Ubuntu Server 24.04 or 26.04 LTS today; the hardened OS image comes later). Everything else
is in the bundle. The stack lives in `/opt/zenconnect`:

```
/opt/zenconnect/
  stack/            the running release's files plus site data (.env, tenants.json, secrets/, certs/; mode 600)
  releases/<v>/     current and previous release (stack/ and bin/zenctl)
  backups/          automatic pre-update backups (newest 3)
  keys/             extra trusted public keys (*.pub)
  state.json        installed and previous version, phase, history
```

## Operating it

```sh
zenctl verify  zenconnect-0.2.0.zcb                         # signature + every file checked
zenctl install zenconnect-0.1.0.zcb --set SIP_IP=10.0.0.20  # first install; --set is needed on a host with no default route
zenctl status
zenctl update  zenconnect-0.2.0.zcb                         # exit 3 = failed and rolled back
zenctl backup  --out /media/usb/site.zcbackup --passphrase-file /root/backup-pass
zenctl restore /media/usb/site.zcbackup --passphrase-file /root/backup-pass   # after `zenctl install` on new hardware
```

Install the boot unit so an update interrupted by a power cut is rolled back at the next boot:

```sh
install -m 644 systemd/zenconnect.service /etc/systemd/system/ && systemctl enable zenconnect
```

Scheduled backups and the monthly restore drill (setup, checks and restoring onto new hardware:
[docs/runbooks/backup-restore.md](../../docs/runbooks/backup-restore.md)):

```sh
zenctl backup --scheduled      # encrypted backup to backup-policy.json's target, prune, status for the ops service
zenctl restore-test            # restore the newest backup into a scratch database, check it, time it (target 2 h)
install -m 644 systemd/zenconnect-backup.* systemd/zenconnect-restore-test.* /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now zenconnect-backup.timer zenconnect-restore-test.timer
```

What an update does, in order: verify the bundle (nothing changes if it fails), load its
images, take a full backup, stop the current release, switch the files (site files are never
touched), run the start sequence (data plane, `migrate.sh`, `provision.py`, everything), wait
until every container is healthy and the health hooks pass. If anything fails, it puts the
previous release back and restores the backup, so database migrations are undone too.

## Building a bundle

```sh
deploy/appliance/build-bundle.sh --version 0.1.0 --key /secure/zenconnect-release --out dist/
```

It builds the images (skip with `--no-build`), tags each service image as
`zenconnect-appliance/<service>:<version>`, writes `docker-compose.appliance.yml` so the
appliance runs exactly those images, saves them, adds `zenctl`, and signs the manifest.
`.env`, SIP credentials, keys and generated FreeSWITCH config are never put in a bundle.

### Release keys

```sh
zenctl keygen --out zenconnect-release-2026   # private key (600) + zenconnect-release-2026.pub
```

Generate the release key on an offline machine and keep the private key off this
repository. Commit only the `.pub` file to `zenctl/keys/` so every `zenctl` trusts it. CI
tests use a throwaway key made for each run. There is no production key yet.

## Tests

```sh
deploy/appliance/test/e2e.sh          # ~5 minutes; needs Docker, Go, jq
deploy/appliance/test/real-stack.sh   # needs what the phase tests need (SIPp, sudo, jq) plus Go
(cd deploy/appliance/zenctl && go test ./...)
```

Both run in CI (`.github/workflows/appliance.yml`) on changes to `deploy/`, `tests/` or the workflow.
