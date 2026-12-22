# Phase 5 release notes: scale and uptime

What an operator has to know before installing this release over Phase 2 (`95df7ca`).

## Before the release

- Apply migrations 170 and 171. Release ops, ops-host, web-admin and pbx-control, and Kamailio, FreeSWITCH and
  RTPEngine, whose images change this time (their sizes became settings, and Kamailio can hold new calls back for
  a moment). Those three end the calls in progress when they restart: this once, plan it outside office hours. Later
  updates can use `zenctl rollout`, which waits for a moment without calls.
- **No new firewall rule** for the default size. The settings keep the ports 16384-16584. For more than 40 calls at
  once, choose a size and open its ports: docs/ops/sizing.md.
- A site with its own Compose file does not get the new settings by itself. Compare `RTP_PORT_*`, `FS_*`, `KAM_*`,
  `RTPE_THREADS`, `POSTGRES_MAX_CONNECTIONS` and the memory limits with the stock file. FreeSWITCH needs 1 GB: at
  384 MB it was stopped by the kernel in the load test, with every call on it. ops-host counts calls and audio
  ports by asking RTPEngine on 127.0.0.1:2223.
- Nothing starts by itself: the standby server, the public status page and scheduled updates are off until somebody
  sets them up.

## What changes

- **Updates without dropped calls**: `zenctl rollout`, or `zenctl update --rolling` (docs/adr/0045).
- **Standby server** with automatic takeover: two servers of the same size, a small third machine as witness, and one
  spare address in the same network (docs/runbooks/standby-server.md). Calls in progress on a server that fails are
  lost; new calls work again in well under a minute.
- **System > Capacity**: calls, audio ports, processor, memory and more over an hour to a year. New alerts:
  `server_busy`, `memory_low`, `audio_ports_low`, and five about the standby server.
- **Public status page** at `/status`, in English and Arabic. Off until an administrator switches it on under
  System > Public page. It names no customers, numbers or servers.
- **System > Backups** shows how long each part of a restore took, and the time to recover the whole server.
- **A call without a free audio channel is refused** with a reason. Before, it connected without sound.
- **Supervisors limited to their own queues** no longer see the whole company's calls in the call list, on the start
  page and in the call costs. Sites that use this setting should install that fix first (`9a20344`, on its own).
- The start page's figures can be up to 5 seconds old.
- **Recovery from a backup brings the AI services back too.** Before, the AI gateway and integrations kept restarting
  after a restore, because they could not read the callers' public keys (`4eb568c`).

## Going back

Migrations 170 and 171 add tables and two allowed values; the earlier release runs with them. Put the earlier images
back. If a larger size was set, run `size.py small` first: the earlier RTPEngine image always uses 16384-16584.
