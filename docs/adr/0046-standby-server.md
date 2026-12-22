# ADR 0046: A standby server that takes over

- Status: Accepted for the build (improvement plan, phase 5, item 3)
- Date: 2026-12-22
- Owner: `deploy/appliance/zenctl` (`internal/ha`, `internal/docker/pair.go`)
- Builds on: ADR 0007 (appliance, one server), ADR 0045 (updates)
- How to set it up and use it: [standby-server.md](../runbooks/standby-server.md)

## Context

One server runs everything. When it fails, calls stop until somebody repairs it or restores a backup. The plan
asks that the main server can be switched off and new calls work again within an agreed time.

## Decision

1. **Active and standby, not two active ones.** FreeSWITCH, pbx-control and the queues keep the state of a call
   in memory, and PostgreSQL has one writer. The standby holds a current copy of the data, with its services
   created but stopped. Calls that are up when the server fails end; new calls work after the takeover.

2. **Three votes.** Two servers alone cannot tell "the other one is gone" from "the cable is out" and would both
   start. A third small machine, the *witness*, votes too. It holds no customer data and its certificate does
   not open any. The server that has the lease from two of the three works.

3. **The lease** lasts 9 seconds and is renewed every 2.25. The holder counts from before it asked and stops 2.25
   seconds early; voters count from their answer, write each grant to disk before they give it, and grant
   nothing new for 9 seconds after a restart. Time is the kernel's time since boot, which nobody can set. So a
   server cut off from the others takes the address down before anybody else may start.
   `TestNeverTwoHolders` runs this against random partitions, lost answers and restarts.

4. **A guard beside the agent.** The agent could crash or hang while the phone system goes on. A second small
   process does one thing: when the lease in the agent's file has run out, it takes the address down and stops
   the stack. An agent that comes back within the lease goes on and nobody notices.

5. **A floating address.** Phones, carriers and browsers use one address, `SIP_IP`, which the working server adds to
   its network card and announces (gratuitous ARP). Clouds do not allow that: there a program
   (`address_hook`) calls the provider's API.

6. **What is copied**, all through one TLS port (8120) with certificates made for the pair:
   - the database, by PostgreSQL's own streaming replication, asynchronous. PostgreSQL has no port on the network:
     the agent carries the connection between the two Unix sockets;
   - recordings, voicemail, settings, keys and releases, every 10 seconds, as files;
   - the software: images that differ are sent over, so the standby never needs an update of its own;
   - which phones are registered where, from FreeSWITCH's own small databases, so that a call to a phone works
     right after the takeover (UDP phones; others connect again by themselves).

   Not copied: sign-ins to the console (people sign in again) and events waiting in NATS.

7. **Old data never comes to work by itself.** The voters remember who worked last and in which term. A standby
   takes over only if its copy belongs to that term and was complete within the last minute. Otherwise it says
   so and waits for the other server or for `zenctl ha takeover --force`.

8. **A server that returns** sends the recordings the other one does not have, sets its old database aside (one
   copy, `ha/database-before`), takes a full copy and is the standby. It does not take the work back.

9. **A sick server hands over.** If a service that calls need is down for a minute and the standby is ready, the
   server at work gives its work away. Not while `zenctl` is changing the stack.

## Consequences

- Replication is asynchronous: changes of the last moment before a power cut can be lost (normally less than a
  second; files up to 10 seconds, which come back with point 8 if the disk survives). Waiting for the standby
  on every write would make each call depend on both servers.
- Docker's restart policy becomes `on-failure` on a pair: after a power cut nothing starts before the agent has asked.
- The agent runs as root, because it moves an address and stops containers. The witness does not need to.
- A machine whose whole virtual machine is frozen by its host and later resumed can believe in its lease for a
  moment longer than it should. Where that can happen (snapshots with memory, live migration), leave the witness and
  the servers out of it.

## Checked

`deploy/appliance/test/pair.sh`, 2026-12-22, two servers and a witness as isolated networks on one 4-core VM, the
whole stack, an almost empty database:

| What happened | Result |
|---|---|
| Power cut of the server at work, a call every second | calls worked again after 16 s |
| A call to a phone that had registered at the lost server | rang without registering again |
| The lost server returns | standby again after 34 s, its last recording saved |
| Planned handover | no new calls for 15 s, nothing lost |
| Network cable out | it gave up before the other began, never both |
| Agent killed and restarted | not noticed |
| Agent hangs | guard stopped the work, the other took over, never both |
| Standby was away for a minute, then power cut | it waited and said why |

A larger database makes the first copy longer, not the takeover. Proposed agreed time: 60 seconds.
