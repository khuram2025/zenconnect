# Runbook: a standby server

What it does and why: [ADR 0046](../adr/0046-standby-server.md).

## What you need

- A **second server** of the same size, with its own disk, on the same network as the first (same switch or VLAN).
- A **witness**: any small Linux machine that is always on and does not fail together with either server. 1 core and
  256 MB are enough. Not a virtual machine on one of the two servers.
- **One more IP address.** The address phones use today becomes the floating address. Each server needs its
  own address besides it.
- TCP port 8120 open between the three machines, and closed to everybody else.
- Linux, Docker with Compose v2, `iproute2`, and `zenctl` in `/usr/local/sbin` on both servers. The witness needs only
  `zenctl`.
- Whatever stands in front of the stack on the first server (the nginx with the public certificate, the firewall)
  also on the second one. `zenctl` copies the stack, not the machine.

In a cloud, a server cannot take an address by itself. Write a small program that is called with `up 10.0.0.10/24`
or `down 10.0.0.10/24`, moves the address with the provider's API and adds it to or removes it from the network card, and
name it with `--address-hook`. On AWS that is a secondary private address (with the Elastic IP on it), and the instance
role needs `ec2:AssignPrivateIpAddresses`. This has not been tested on AWS.

## Set up

Plan 10 minutes without calls: the services are created again once.

1. Give the first server a new own address, for example 10.0.0.11, beside the one phones use (10.0.0.10).
   Check that you can reach it there. Remove 10.0.0.10 from its permanent network configuration: from now on the agent
   adds it.
2. Take a backup (`zenctl backup`).
3. On the first server:

   ```
   zenctl ha init --name a --address 10.0.0.11 --peer b=10.0.0.12 --witness w=10.0.0.13 \
          --floating 10.0.0.10/24 --interface eth0
   ```

   For a compose project that `zenctl` did not install add `--stack /path/to/deploy/compose --project zenconnect`, and
   `-f` for each compose file. Set `BACKUP_STATUS_DIR` as described in the operations runbook if it is not the default.
4. Move `join-b.json` to the second server and `join-w.json` to the witness, over SSH. They hold a private key: run
   `zenctl ha join <file>` there and delete the file on both machines.
5. Install the services from `deploy/appliance/systemd`:
   - witness: `zenconnect-ha-witness.service`
   - both servers: `zenconnect-ha-guard.service`, `zenconnect-ha.service`; `zenconnect.service` stays

   Start the witness, then the first server. When `zenctl ha status` says `a active`, start the second one. It copies
   everything by itself.
6. `zenctl ha status` says `b standby ready to take over`. Do a drill (below) before you rely on it.

## Every day

| | |
|---|---|
| See how it stands | `zenctl ha status`, or System > Health in the console |
| Update | on the server at work: `zenctl update` or `zenctl rollout`. The standby copies the software |
| Maintenance on the server at work | `zenctl ha switchover`, then work on it. Calls that are up end: pick a quiet hour |
| Shut down or restart a server | just do it: the one at work hands over first |
| Backups | run on both; the standby skips them |
| Files on one server only | `zenctl ha missing`; the console warns about them |

## Drill

Every three months, in a quiet hour, on the server at work: `systemctl stop zenconnect-ha-guard zenconnect-ha && reboot -f`, or pull
the plug. Call a phone and an outside number when `zenctl ha status` on the other one says `active`. The time without
service is in System > Health and in `zenctl ha status`. The other server becomes the standby by itself.

## When something is wrong

**The standby says "the copy here is not recent" and nobody works.** The standby was not up to date when the other
server went. Start the other server: it has everything. Only if it is lost for good:
`zenctl ha takeover --force`. What the copy does not have is lost.

**A server says "neither the other server nor the witness answers".** It cannot know whether the other one works, so it
does nothing. Repair the network or the witness. If the other server and the witness are both really off:
`zenctl ha takeover --force --alone`. If the other server is *not* off, both work and phones reach either of them.

**The witness is gone.** Calls go on. Replace it soon: as long as it is missing, the loss of one server stops everything.
A new witness needs a new `init` (remove `/opt/zenconnect/ha` on all three first, in a quiet hour).

**The standby stays in `copying`.** `journalctl -u zenconnect-ha` says at what. Usually disk space: a server that returns
needs room for its old database and the new one.

**"Files are on one server only."** That server cannot read them, usually because its disk is failing. After three
attempts the pair goes on without them: the standby stays ready, and a switchover works. This holds for recordings,
voicemail and call records. A setting or a key that cannot be read still keeps the standby from being ready, because
it may not work without it. `zenctl ha missing` names the files and the server that has them. The pair never
deletes them there, nor replaces them with the part of a recording that the other server copied while it was written.
It tries them again every ten minutes, also after the two have changed places. Check its disk
(`dmesg`, `smartctl`), and copy the files from a backup if they matter. To give one up, delete it on that server. Do not
replace that server's disk before you have them: when an empty server joins, the list ends and only the journal of
`zenconnect-ha` still names them.

**After a takeover something of the last minutes is missing.** The old database of the returned server is in
`/opt/zenconnect/ha/database-before` until it returns the next time.
