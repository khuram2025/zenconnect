# ADR 0170: Figures over time, capacity and a public status page

- Status: Accepted for the build (improvement plan, phase 5, item 5)
- Date: 2026-12-22
- Owner: `services/ops` (`internal/history`), screens in `services/web-admin`
- Builds on: the ops service (services/ops, migration 092)

## Context

`ops` checks everything every 15 seconds and `/metrics` gives the figures to a customer's own monitoring. Nothing was
kept, so nobody could see that a server comes closer to its limit, or answer "was it down last Tuesday?".
People without an account had no way to see whether a problem is known.

## Decision

1. **The history is in PostgreSQL**, not in a separate metrics database. It is about twenty figures, one row a minute
   for 2 days, one per 10 minutes for 15 days, one per hour for 400 days (under 15,000 rows). A customer who wants
   more scrapes `/metrics`. If the database is away, up to a day of minutes waits in memory and is written afterwards, so
   that the outage itself is in the history.
2. **`ops-host` measures the server**: processor, memory, and from RTPEngine the phones and lines on a call and the
   audio ports in use. These run out first (docs/ops/sizing.md). New alerts: `server_busy`, `memory_low`, `audio_ports_low`.
3. **What could not be measured is not zero and not 100%.** It is a gap in the chart and a grey day on the status page.
   While the whole server is off nothing measures; that time is not counted, and the pages say so. The time without
   service when a standby takes over is measured by the pair's agents and listed under System > Backups.
4. **System > Capacity** shows the figures from one hour to one year, with a table of the same values.
5. **A public status page at `/status`**, for people without an account:
   - off until an administrator of the appliance turns it on;
   - seven parts of the product in plain words with their state now and per day for 90 days, and notices
     that administrators write. No figures, service names, versions, host names, companies or error texts;
   - in English and Arabic, by the visitor's browser or a button;
   - a state must hold for 45 seconds before it shows, so an update does not look like an outage;
   - web-admin answers from a copy that is at most 10 seconds old, with a limit per address.
6. The tables (migration 170) are visible only in the site's scope, like the other site rows of `ops`.

## Consequences

- The page is on the server it reports about. It shows a part that is down, not a server that is down. With a standby
  server it comes back with the takeover. For a warning from outside, an outside monitor should open `/status`.
- "Works" means that the health checks pass. It does not prove that a certain carrier or a phone works.
