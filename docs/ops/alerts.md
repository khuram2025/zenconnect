# Appliance alerts

The `ops` service (services/ops) checks the appliance every 15 seconds and raises an alert when one of
the rules below holds for its hold time. An alert resolves by itself when the condition clears. Every
alert and every change of state is kept in `ops_alerts` / `ops_alert_events` (migration 092) and shown
on **System > Alerts** in the console, where an admin can acknowledge it.

## Who sees what

- Site alerts (services, database, bus, disk, certificates, backups, licence) belong to the appliance:
  the platform admin and, on a one-company appliance, that company's admins see them.
- Company alerts (trunks, queues, AI providers, connections, audit chain) are shown only to that
  company (row-level security on `app_current_tenant()`).

## Notifications

Admins add notification channels on **System > Alerts > Channels**: email, Microsoft Teams, SNMP trap and
syslog, each with a minimum severity.

- **Email is sent**, through the mail account the company set up under SMTP & email
  (migration 145). ops puts the message in the company's mail queue and web-admin delivers it, trying again
  when the mail server refuses. The appliance's own alerts use the account of the site company:
  `ZC_SITE_COMPANY_ID` or `ZC_SITE_COMPANY` (its short name), or the oldest company on a one-company
  appliance. With several companies (`ZC_DEPLOYMENT=multi`) set one of them, or they are not sent.
- **Teams, SNMP and syslog are only written down** (status `mocked`): the message is rendered exactly as it
  would be sent (Teams Adaptive Card JSON, SNMP trap varbinds under the placeholder enterprise OID
  1.3.6.1.4.1.65535, RFC 5424 syslog line) but nothing leaves the appliance.

Every message is kept in `ops_notifications`: `queued` (with the mail queue), `sent`, `failed` with the
reason (for example e-mail delivery is off), or `mocked`. A Teams webhook URL is a secret and is never shown
back or exported. Every transition is also published on the event bus as `zc.<tenant>.ops.alert_fired` /
`zc.<tenant>.ops.alert_resolved`.

An alert that the database is down can be neither stored nor sent, because the mail queue is in the database,
and nothing is sent while web-admin is down (the messages go out when it is back). Watch `/metrics` from
another machine to hear about those.

FreeSWITCH, Kamailio, RTPEngine and the media gateway run on the host network, out of reach of the ops
container. The small `ops-host` service checks them from there every 10 seconds and reports over the event
bus. If it falls silent, they show as unknown and an alert under Monitoring fires.

## Thresholds

Defaults below; `OPS_DISK_LOW_PCT` and `OPS_QUEUE_WAITING` override the two most often tuned ones.
Queue targets themselves are set per queue (service level goal and abandon limit, migration 073).

## Rules

<!-- alert-rules:begin (generated from services/ops/internal/alerts/rules.go; UPDATE_DOCS=1 go test ./internal/alerts) -->

### Services

1. **`service_down`** (critical) A service is down.
   - When: A ZenConnect service fails its health check (HTTP /healthz, or it is missing from the event bus).
   - Holds for: 1 minute
   - What to do: Open System status to see which service. `docker compose ps` on the appliance shows if it restarts; its logs are under System > Logs. Restart it with `docker compose up -d <service>`; if it keeps failing, make a support bundle.

2. **`service_degraded`** (warning) A service is degraded.
   - When: A service answers but reports that a dependency is not ready (/readyz not ok).
   - Holds for: 2 minutes
   - What to do: Check the dependency it names (database, event bus, another service) on System status.

### Data

3. **`postgres_down`** (critical) The database is down.
   - When: PostgreSQL does not answer.
   - Holds for: 30 seconds
   - What to do: Everything stops working without the database. Check the postgres container and the disk; restore from the latest backup only if the data directory is damaged (docs/runbooks/backup-restore.md).

4. **`postgres_connections_high`** (warning) Database connections nearly used up.
   - When: Open connections reach 80% of max_connections.
   - Holds for: 5 minutes
   - What to do: A service may be leaking connections. Find it in System status (connections by service) and restart it; raise max_connections only on a larger appliance.

5. **`nats_down`** (critical) The event bus is down.
   - When: NATS does not answer its health check.
   - Holds for: 30 seconds
   - What to do: Live screens, queues and AI agents depend on the bus. Check the nats container and its disk volume.

6. **`nats_storage_high`** (warning) Event storage nearly full.
   - When: JetStream storage reaches 80% of what it reserved.
   - Holds for: 10 minutes
   - What to do: Old events are kept by stream limits; check which stream grows on the NATS monitoring page and free disk space.

7. **`valkey_down`** (critical) The session store is down.
   - When: Valkey does not answer PING.
   - Holds for: 30 seconds
   - What to do: Nobody can sign in to the console while it is down. Check the valkey container.

8. **`session_store_full`** (critical) The session store is nearly full.
   - When: The sign-ins in Valkey use 80% of its memory limit, or it has removed some to make room.
   - Holds for: 1 minute
   - What to do: When it is full nobody can sign in; people already signed in stay. Raise VALKEY_MAXMEMORY (and VALKEY_MEM_LIMIT to twice that) and restart valkey: sign-ins are kept on disk. If it removed sign-ins, its maxmemory-policy must be noeviction.

### Host

9. **`disk_space_low`** (warning) Disk space low.
   - When: Less than 15% of a disk is free.
   - Holds for: 5 minutes
   - What to do: Recordings and backups use most space. Check the recording retention, move old backups to other storage, or add disk.

10. **`disk_space_critical`** (critical) Disk nearly full.
   - When: Less than 5% of a disk is free.
   - Holds for: 1 minute
   - What to do: The database and recordings stop writing when the disk fills. Free space now (old backups first), then fix the cause.

11. **`server_busy`** (warning) The server is close to its limit.
   - When: All processor cores together are 85% busy. Audio starts to break up soon after.
   - Holds for: 5 minutes
   - What to do: Compare the calls on System > Capacity with the supported size (docs/ops/sizing.md). Move the appliance to a larger server before you add phones, and pause campaigns meanwhile.

12. **`memory_low`** (warning) Memory nearly used up.
   - When: 92% of the server's memory is in use (not counting what can be freed).
   - Holds for: 5 minutes
   - What to do: When memory runs out the system stops a service, and calls with it. `docker stats` shows which service uses it; make a support bundle and restart that service in a quiet hour, or add memory.

13. **`certificate_expiring`** (warning) A certificate expires soon.
   - When: A certificate the appliance serves expires within 30 days.
   - Holds for: at once
   - What to do: Renew it (deploy/compose/certs.sh for the built-in ones, or install the company's certificate) and restart the edge.

14. **`certificate_expired`** (critical) A certificate has expired.
   - When: A certificate the appliance serves is past its expiry date.
   - Holds for: at once
   - What to do: Phones, browsers and trunks refuse expired certificates. Renew it now.

15. **`certificate_unreadable`** (warning) A certificate cannot be read.
   - When: A certificate file is missing or not a valid certificate.
   - Holds for: at once
   - What to do: Check the file in the certs directory; regenerate it with certs.sh.

### Telephony

16. **`trunk_down`** (critical) A SIP trunk is down.
   - When: A trunk's registration fails, its carrier stopped answering the regular check, or its line has no link. A trunk that still carries calls is not down.
   - Holds for: 2 minutes
   - What to do: Calls over this trunk fail or move to the next one in the fallback order. Check Lines > Trunk health for the carrier's answer (e.g. 403 = credentials).

17. **`trunk_lines_full`** (warning) All lines of a SIP trunk are in use.
   - When: The calls on a trunk reach the number the carrier allows (in total, or outgoing).
   - Holds for: 1 minute
   - What to do: New calls on this trunk are refused until one ends. If it happens often, order more channels from the carrier and raise the trunk's limit. Campaigns leave a share free for normal calls (DIALER_TRUNK_RESERVE_PCT).

18. **`audio_ports_low`** (warning) Audio ports nearly used up.
   - When: 80% of the audio ports are in use. A new call without a free port is refused (503).
   - Holds for: 30 seconds
   - What to do: Choose the next size with deploy/compose/size.py and open its port range in the firewall (docs/ops/sizing.md).

### Contact center

19. **`queue_below_target`** (warning) A queue misses its target.
   - When: A queue's service level is below its goal, or its abandon rate above its limit (judged by the queue router from 10 contacts a day).
   - Holds for: at once
   - What to do: See the wallboard: add agents to the queue or move skills. The alert clears when the queue is on target again.

20. **`queue_waiting_high`** (warning) Many contacts waiting.
   - When: 10 or more contacts wait in a queue, or the longest has waited 5 minutes.
   - Holds for: 2 minutes
   - What to do: Open the wallboard. Bring agents back from away, or turn on overflow or callbacks for the queue.

21. **`queue_no_agents`** (critical) Contacts waiting with no agent signed in.
   - When: A queue has contacts waiting and no agent logged in to it.
   - Holds for: 2 minutes
   - What to do: Nobody can answer these contacts. Sign agents in, or set the queue's overflow when no agents.

22. **`queue_updates_stopped`** (critical) A queue with contacts waiting has gone silent.
   - When: The queue router reported contacts waiting (it does so every 5 seconds) and then nothing for a minute.
   - Holds for: at once
   - What to do: The router may be stuck, and callers may wait without being offered to anyone. Check the acd service and the event bus on System status; `docker compose restart acd` puts waiting calls back in their queues.

### AI

23. **`ai_provider_failing`** (warning) An AI provider is failing.
   - When: An AI provider key fails its test (AI settings).
   - Holds for: at once
   - What to do: AI features fall back to the next model in the list. Check the key and the provider's status in AI settings.

### Integrations

24. **`connector_down`** (warning) A connected system is unreachable.
   - When: A connection's health check fails (unreachable, error or sign-in refused).
   - Holds for: 2 minutes
   - What to do: Screen pops and AI actions on that system stop. Open Integrations for the reason; renew credentials if sign-in was refused.

### Backups

25. **`backup_failed`** (critical) The last backup failed.
   - When: The latest scheduled backup did not finish.
   - Holds for: at once
   - What to do: See System > Backups for the error (often disk space or the backup target not mounted). Run `zenctl backup --scheduled` by hand once fixed.

26. **`backup_overdue`** (warning) No recent backup.
   - When: No backup has succeeded for 26 hours (backups run daily).
   - Holds for: at once
   - What to do: Check that the backup timer runs (`systemctl list-timers zenconnect-backup`) and that the target is mounted.

27. **`backups_not_configured`** (info) Scheduled backups are not set up.
   - When: No scheduled backup has ever reported to this appliance.
   - Holds for: at once
   - What to do: Set up the backup policy and timers (docs/runbooks/backup-restore.md, section 1).

28. **`restore_test_failed`** (critical) The restore drill failed.
   - When: The latest monthly restore drill could not restore and check the newest backup.
   - Holds for: at once
   - What to do: A backup that does not restore is no backup. See the drill's report on System > Backups, fix it, and run `zenctl restore-test` again.

29. **`restore_test_overdue`** (warning) No restore drill this month.
   - When: Backups run but no restore drill has passed for 35 days.
   - Holds for: at once
   - What to do: Check the monthly timer (`systemctl list-timers zenconnect-restore-test`) or run `zenctl restore-test`.

### Standby server

30. **`standby_not_ready`** (warning) The standby server could not take over now.
   - When: The other server of the pair does not answer, or its copy of the data is not up to date.
   - Holds for: 5 minutes
   - What to do: Calls go on, but nothing takes over if this server fails. Run `zenctl ha status` on the standby: it says what it waits for (docs/runbooks/standby-server.md).

31. **`standby_files_missing`** (warning) Recordings are on one server only.
   - When: One of the two servers has recordings, voicemail or call records that it cannot read, so the other has no copy.
   - Holds for: at once
   - What to do: The standby takes over all the same, without them. `zenctl ha missing` names them and the server that has them: check its disk soon (docs/runbooks/standby-server.md).

32. **`witness_lost`** (warning) The witness does not answer.
   - When: The third machine, which decides when the two servers lose sight of each other, cannot be reached.
   - Holds for: 5 minutes
   - What to do: Calls go on, but as long as it is missing the loss of either server stops everything. Start it, or check TCP port 8120 to it.

33. **`standby_agent_stopped`** (critical) The pair's agent does not report.
   - When: `zenctl ha agent` on the server at work has written no status for a minute.
   - Holds for: at once
   - What to do: Without the agent nothing takes over, and this server stops when its lease ends. `systemctl status zenconnect-ha` and `journalctl -u zenconnect-ha`.

34. **`working_alone`** (critical) This server works without the others' agreement.
   - When: An operator told it to go on with `zenctl ha takeover --force --alone`.
   - Holds for: at once
   - What to do: If the other server starts to work too, phones reach either of them. Bring the witness or the other server back: this ends by itself then.

35. **`standby_took_over`** (warning) The standby server took over.
   - When: The server at work failed or was ill within the last 24 hours, and the other one took its place.
   - Holds for: at once
   - What to do: Find out why the first server stopped before you need it again. It becomes the standby by itself when it is back.

### Licence

36. **`licence_expiring`** (warning) The licence expires soon, or a limit is near.
   - When: The licence expires within 30 days, or 90% of a licensed limit is in use.
   - Holds for: at once
   - What to do: Ask your supplier for a renewed licence and install it in System > Licence.

37. **`licence_breach`** (critical) The licence has expired or a limit is exceeded.
   - When: The licence is past its expiry date, over a limit, or issued for other hardware. Calls continue; after 30 days nothing more can be added.
   - Holds for: at once
   - What to do: Install a new licence in System > Licence. Calls and chats are never cut by the licence.

38. **`licence_missing`** (info) No licence installed.
   - When: No licence file is installed (evaluation).
   - Holds for: at once
   - What to do: Install the licence file from your supplier in System > Licence.

### Security

39. **`audit_chain_broken`** (critical) The audit log was changed.
   - When: The latest audit-chain check found a changed, removed or inserted entry.
   - Holds for: at once
   - What to do: Treat as a security incident: the check names the first bad entry (Audit log page). Keep the database as it is and compare with the published chain heads.

### Monitoring

40. **`monitoring_source_error`** (warning) Monitoring cannot read a source.
   - When: The monitor itself cannot read one of its sources (a table, a status file, the bus).
   - Holds for: 5 minutes
   - What to do: The status shown may be incomplete. The error names the source; check the ops service's logs.

<!-- alert-rules:end -->
