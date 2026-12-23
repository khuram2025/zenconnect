# ADR 0045: Updates without dropped calls

- Status: Accepted for the build (improvement plan, phase 5, item 4)
- Date: 2026-12-22
- Owner: `deploy/appliance/zenctl` (`internal/rollout`), the gate in `deploy/compose/telephony/kamailio`
- Changes: ADR 0007 (updates stop the whole stack). That way of updating stays the default of `zenctl update`.

## Context

`zenctl update` stops every service, switches the release and starts again. Every call in progress ends, and
no call works for a minute or more. Servers that are not set up by `zenctl` are updated by hand, one service at
a time, and the person doing it has to know which services end calls.

A call in progress cannot be moved from one FreeSWITCH to another: the audio, the recording and the state of
the call live in that process. So the services that carry calls can only be replaced when no call is up.

## Decision

1. **Two kinds of service.** Most services can be replaced while calls go on. The *quiet* ones carry calls
   or hold their state, and wait for a moment without calls: `postgres`, `valkey`, `nats`, `freeswitch`,
   `rtpengine`, `media-gateway`, `pbx-control`, `ai-gateway`, `voice-agent`, `livekit`, `turn`, and the edge:
   `kamailio`, `webphone`. The list is `rollout.DefaultPlan` and a release can replace it in `appliance.json`.

2. **`zenctl rollout`** compares what runs with the compose files and the local images, replaces the changed live
   services one by one, then waits until no call and no meeting is up. It works on an installed appliance and,
   with `--stack <directory>`, on any compose project. `zenctl update <bundle> --rolling` does the same with a
   signed release.

3. **New calls are held, not refused, during the restart.** The edge answers `100 Trying` and asks its gate
   again after 1 second (later every 3 seconds) for up to 38 seconds. The caller hears nothing for some
   seconds, then the call goes through. FreeSWITCH is told to start no new calls before the last look at the
   number of calls, so that a call from the dialer cannot slip in between.

4. **The edge is replaced first, at a moment of its own.** Held calls live in the edge's memory, so it cannot
   restart while it holds calls. It stays silent for those two seconds instead: phones repeat a request that
   got no answer. The new edge then holds the calls for the others.

5. **If calls never stop**, `rollout` gives up after `--max-wait` (30 minutes) with exit code 4. The live services are
   up to date by then, the ones that carry calls are untouched, and it can be run again later. Two flags are for
   busy sites, and both are a choice of the operator: `--refuse-after 10m` tells new callers to try again
   later so that the current calls can run out (emergency numbers still pass, the dialer is stopped), and
   `--force` cuts what is left at the end.

6. **The gate opens by itself.** It expires 45 seconds after it was last set and `zenctl` renews it every 15, so a
   `zenctl` that dies cannot leave the phones dead.

7. **Database changes only add.** During a rolling update, and after it was undone, the services of the old
   release work on the new schema. A release that removes or renames something the release before it still uses
   sets `rolling_blocked` in `appliance.json` to the reason, and `--rolling` refuses it. If a rolling update
   fails, the old services come back and the data written meanwhile stays. The full backup is still taken before.

## What this does not do

- Phones connected over TLS or WebSocket (browser and mobile phones) lose that connection when the edge is
  replaced and connect again by themselves. No call is up then, but a call *to* such a phone fails until
  it is back.
- With calls around the clock, waiting for a quiet moment does not end. `--refuse-after` is the answer on one
  server. With a standby server (ADR 0046) the same rule holds: calls do not move between servers.

## Checked

`tests/rollout_test.sh` replaces the services on a running stack while one call is up and a new call starts
every second. On 2026-12-22 (4-core cloud VM): the call that was up went on to its end, all 45 new calls were
answered, 11 of them after waiting for the restart, the longest 10.9 seconds.
`deploy/appliance/test/e2e.sh` covers `update --rolling`, also to a release that does not start.
