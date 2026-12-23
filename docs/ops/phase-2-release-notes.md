# Phase 2 release notes: every call reliable

What an operator has to know before installing this release over the December 2026 baseline (`f81b7d0`).

## Before the release

- Apply migrations 148 and 149. There is no 147.
- Release pbx-provisioner, pbx-control, acd, dialer, reporting, ops, channels and web-admin together. ops-host is new
  and uses the ops image. The images of FreeSWITCH, Kamailio and RTPEngine do not change.
- A site with its own Compose file does not get the new limits by itself. Take over the changes listed in
  `docs/runbooks/operations.md`: PostgreSQL connections and memory, the Valkey policy, ops-host and the site
  company for alert mail. `node ci/check-limits.mjs` adds up the connections of the stock file.
- PostgreSQL and Valkey must restart once for the new limits. Calls in progress go on, but plan it outside
  office hours.

## What changes for users

- **Answered calls.** A call counts as answered when a person or an AI agent took it. Callers who only heard the
  phone menu are shown apart as "menu only". Answer rates and totals change, also for past periods.
- **Time zone.** Days and hours follow the company's reports time zone, else the zone of its business hours. A
  reports time zone of UTC counts as not chosen.
- **Agents** set to Away after a missed call can go back to available from the status menu on any page.
- **Lines.** A carrier that carries calls but ignores status checks is no longer shown as faulty.
- **Campaigns** leave 20% of a limited trunk, at least one line, for normal calls. A trunk with one line is not
  used by campaigns unless `DIALER_TRUNK_RESERVE_PCT` is 0.
- **Agent workspace.** When a queue call rings but the browser phone does not get it, the page says so and offers to
  reconnect that phone. Somebody who called before without reaching a person is no longer shown as a new caller.
  Previous calls show on every site, queues have readable names, and the call that rings is not counted as waiting.
- **Calls without a real transcript** say so, instead of "Legacy speech markers". They were processed without a
  speech-to-text service, and need one before they can be processed again.
- **Dark theme.** Labels, badges and buttons that were hard to read have more contrast.

- **Several phones on one extension.** Queue calls, callbacks, calls placed from the desk phone and agent-first
  campaigns ring all of them. A phone or browser that is gone no longer stops the others, and the call record is
  that of the phone that answered. If no phone answers a callback, a desk phone call or a campaign call, no call
  record is written.

## Alerts

- Email channels that were only recorded until now start sending through the company's mail account. Check the
  recipients on System > Alerts > Channels first. Teams, SNMP and syslog are still only recorded.
- Email needs a working account and delivery switched on under SMTP & email.

## After the release

- About 30 seconds after the first start of acd, calls left open as "connected" by earlier restarts are closed.
- The media relay for browser phones on strict networks is off. It starts only with the `turn` profile and
  `TURN_URLS` and `TURN_SECRET`.

## Known limits

- Voicemail reached after a phone rang still counts as answered: the call record cannot tell it from a
  forwarded call.
- After a transfer, the event that frees the first agent can be missing; the queue service then frees the agent
  by its own check.
- A call an agent answers while the queue service is down is not recorded as handled by that agent.
