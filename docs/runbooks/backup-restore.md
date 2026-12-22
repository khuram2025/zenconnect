# Backups, the restore drill and restoring onto new hardware

For the person who runs a ZenConnect appliance. Build plan task P6-03. Commands run as root on the
appliance; `zenctl` is in `/usr/local/sbin`, the appliance in `/opt/zenconnect`.

## 1. Set up scheduled backups (once)

1. **Give the backups a home that is not the appliance's own disk**: a NAS share or a second disk,
   mounted for example at `/mnt/zenconnect-backups` (add it to `/etc/fstab` so it comes back after a
   reboot). If the mount is missing at backup time, the backup fails and an alert is raised; it never
   falls back to the system disk.
2. **Choose the passphrase** (at least 12 characters) and store it where only root can read it:

   ```sh
   install -d -m 700 /etc/zenconnect
   (umask 077; printf '%s\n' 'your long passphrase' > /etc/zenconnect/backup-passphrase)
   ```

   Keep a second copy **off the appliance** (password manager, sealed envelope). Backups hold the
   database, call recordings, voicemail, certificates and the site's secrets, so they are always
   encrypted, and without the passphrase nobody, including support, can restore them.
3. **Write the policy** `/opt/zenconnect/backup-policy.json` (example in
   `deploy/appliance/systemd/backup-policy.example.json`):

   | Field | Default | Meaning |
   |-------|---------|---------|
   | `target_dir` | required | where backups go (must exist) |
   | `passphrase_file` | required | mode 600 or stricter |
   | `keep_daily` | 7 | newest backups kept |
   | `keep_monthly` | 3 | plus the newest backup of each of the last N months |
   | `min_free_pct` | 5 | refuse to start when the target is fuller than this |
   | `drill_max_minutes` | 120 | the restore drill fails when it takes longer |

   Only files named `zenconnect-<host>-<time>.zcbackup` are ever pruned.
4. **Turn on the timers** (daily backup at 02:30, drill on the first Sunday of the month at 04:00):

   ```sh
   install -m 644 deploy/appliance/systemd/zenconnect-backup.* deploy/appliance/systemd/zenconnect-restore-test.* /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable --now zenconnect-backup.timer zenconnect-restore-test.timer
   systemctl start zenconnect-backup.service     # first backup now
   ```
5. **Let the console see the results**: the `ops` service reads
   `/opt/zenconnect/backups/status` (set `OPS_BACKUP_STATUS_DIR`, mounted read-only; the appliance
   compose override does this). **System > Backups** then lists every run.

## 2. Is it working?

- **System > Backups** shows the last backup, its size and checksum, and the last drill with its
  report (tables restored, row counts, volumes, how long it took).
- Alerts (docs/ops/alerts.md): `backup_failed` (critical), `backup_overdue` (no good backup for 26
  hours), `restore_test_failed` (critical), `restore_test_overdue` (no passed drill for 35 days),
  `backups_not_configured` (info, until the first scheduled backup reports).
- On the host: `systemctl list-timers 'zenconnect-*'`, `journalctl -u zenconnect-backup`, and the status
  files in `/opt/zenconnect/backups/status/runs/`.

## 3. The monthly restore drill

`zenctl restore-test` (or the timer) takes the newest backup, decrypts it, checks every file's
checksum, reads every volume archive to the end, restores the database into a **throwaway PostgreSQL
container with no network**, checks that the tables, roles and row-level security are there and
counts the rows of the main tables, then deletes the container and its data. The running appliance is
not touched and keeps taking calls. The drill fails when any step fails or when it takes longer than
`drill_max_minutes` (2 hours by default: the time we promise for a restore of reference data).

Run it by hand after any change to the backup setup:

```sh
zenctl restore-test                                   # the newest backup
zenctl restore-test --file /mnt/zenconnect-backups/zenconnect-zcc-20261216T023000Z.zcbackup
```

The report lists the parts with their times (unpack, files, database, checks), and System > Backups shows them, so
you see when a growing database makes a restore slower.

### Twice a year: recover the whole server on a spare one

The monthly drill proves that the backup can be read. Only a full restore shows how long you would be without
phones, and that calls work afterwards.

1. **Cut the spare server off from the internet and from your carriers first**: its own network with one or two test
   phones, nothing else. The restored system has the same trunk passwords, mailboxes and campaigns as the real one.
   With a way out it would sign in at your carriers and take live calls, send mail and start campaigns.
2. Note the time, then do section 4, steps 1 to 3, on the spare server.
3. Register a test phone, call the echo service (9196) and another phone, and note the time again. That is your
   recovery time. Add what the drill leaves out: noticing the failure, and getting a server ready.
4. The restore itself writes its time down: **System > Backups** on the spare server shows it. To keep the record on
   the real server, copy the newest `/opt/zenconnect/backups/status/runs/*-restore-*.json` to the same folder there.
   It then appears in the list and under "Time to recover the server".
5. Erase the spare server's data: it is a full copy of customer data.

For comparison, `deploy/appliance/test/real-stack.sh --demo-data` does this drill on a test machine (4 processor cores,
15.7 GB). On 22 December 2026, with 224,747 call records (a 1.1 GB database, a 143 MB backup) and hardly any
recordings, the wiped server took a call again after 245 s. The restore was 123 s of that: 6 s to stop, 4 s for files,
36 s for the database, 76 s to start. Recordings come on top, at the speed of the disk.

A standby server (docs/runbooks/standby-server.md) takes over in seconds, but it copies mistakes too: a deleted
queue is deleted on both. It does not replace backups or this drill.

## 4. Restore onto new hardware (the appliance is lost)

Time needed: about 15 minutes plus the restore itself (the drill report shows how long the database
restore takes for this site). You need: the newest backup file, its passphrase, a ZenConnect release
bundle of the **same or a newer** version (the backup's version is in the drill report and in
`zenctl status` history), and the new host prepared as in `deploy/appliance/README.md` (Linux, Docker
with Compose v2).

1. Copy the bundle and the backup to the new host, e.g. into `/root/restore/`. Check the bundle:
   `zenctl verify zenconnect-<version>.zcb`.
2. Install the release. If the new host has a different address, give it now:

   ```sh
   zenctl install /root/restore/zenconnect-<version>.zcb --set SIP_IP=<new address>
   ```
3. Restore. This replaces the new install's database, volumes (recordings, voicemail, certificates)
   and site files (`.env`, `secrets/`, `certs/`, `tenants.json`) with the backup's, then starts the
   stack. Address settings that are not on this host are replaced with this host's address.

   ```sh
   zenctl restore /root/restore/zenconnect-<host>-<time>.zcbackup --passphrase-file /etc/zenconnect/backup-passphrase
   ```

   The time it took, part by part, is written to `backups/status/runs/` and shown in **System > Backups**.
4. Install the boot and backup units again (section 1, steps 2 to 4) and the policy file, then run
   `systemctl start zenconnect-backup.service` so the new box has its own first backup.
5. Check: sign in to the console; **System status** shows every service up; place a test call
   between two extensions and one over each trunk; check that a recording plays.
   If the AI gateway and integrations keep restarting, the release is older than this fix: run
   `chmod 644 secrets/ai-gateway-callers/*.json` in the `stack` folder and restart those two.
6. Things that are tied to the old box and need attention:
   - **Licence**: a licence bound to the old appliance id warns (calls continue) for 30 days. Ask
     your supplier for a licence for the new appliance id (System > Licence shows it).
   - **SIP trunks** that register by IP or that the carrier allows by source address: tell the
     carrier the new address.
   - **Desk phones** provisioned with the old address: change the provisioning URL or DHCP option 66.
   - **Certificates** for a public name move with the backup; update DNS to the new address.

## 5. Restore on the same appliance (data damaged, appliance fine)

Stop and restore in place: `zenctl restore <backup> --passphrase-file ...`. Everything since the
backup was taken (calls, settings, recordings) is lost: to undo one settings change, use
**System > Change history > Revert** instead of a restore.

## 6. If something goes wrong

| Message | Cause and fix |
|---------|---------------|
| `backup target ... is not there (not mounted?)` | mount the share (`mount -a`), check `/etc/fstab`, run the backup again |
| `has only N% free` | free space on the target or lower `keep_daily` |
| `passphrase file ... must not be readable by others` | `chmod 600` it |
| `cannot decrypt backup (wrong passphrase?)` | use the passphrase that was set when the backup was made |
| `backup file ... is corrupted (checksum mismatch)` | the file was damaged in storage: use the previous backup, check the target disk |
| `database restore: ...` in the drill | the drill report names the failing step; keep the backup and contact support with a support bundle (System > Support bundle) |
| `the drill took ..., longer than the ... target` | the restore works but is slow: check the target's read speed, or plan restores with the longer time |
