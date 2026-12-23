# Cloud deployment and mobile release

This source tree includes the December 17 appliance baseline, the subsequent service changes used in the AWS environment and the Flutter 1.1 client. The original cross-platform client is preserved in [clients/mobile-enterprise](../clients/mobile-enterprise). The APK served by the cloud installation is built from [clients/mobile](../clients/mobile).

## Deployment sequence

1. Follow the appliance setup for PostgreSQL, telephony, certificates, service accounts, environment files and the message bus. Keep the existing installation's signing and encryption keys, data volumes and tenant records when upgrading. Back up the database and volumes and test the restore before switching images.
2. Build the services from this revision. Use the existing migration runner in `deploy/compose/migrate.sh` with the matching service roles. The cloud additions are 135 for voice analysis, 136–137 for trunk and destination validation, 138 for call signals, 139 for SIP traces and 140 for mail and reset tokens. Existing installations may have the tables from a manual rollout. Check the schema and migration ledger before applying anything to production.
3. Configure the public URL, deployment mode and media addresses below. Keep the private deployment overrides outside version control. Deploy the web console, provisioning, PBX control, SIP edge, FreeSWITCH, media relay, gateway, intelligence, dialer and voice agent together. Keep the previous images available until you verify registration and media.
4. For the cloud release, provision the signed APK and private prompt directory described below. Include `-f docker-compose.yml -f docker-compose.cloud.yml` when starting the stack from `deploy/compose`. The optional override expects both input paths. The standard appliance can run without the override.
5. Check HTTPS, login, tenant isolation, mobile setup, the APK download from an authenticated session, test calls in both directions and end-of-call cleanup. Verify outgoing email with an approved mailbox only after configuring SMTP. Run SIP diagnostics only for authorized operators and keep trace access restricted.

## Cloud networking

Use the local address for `SIP_IP`, the public media address for `ZC_RTP_ADVERTISE_IP` and the public LiveKit address for `ZC_LIVEKIT_IP`. Leave the two overrides empty for a single-address installation. Set `ZC_PUBLIC_URL` to the external HTTPS origin, `ZC_DEPLOYMENT` to the intended mode and `ZC_SITE_COMPANY` to the intended default company. Restrict network rules to the services in use. Trunk access depends on the provider and the tenant's explicit routes.

The optional [Caddy project](../deploy/cloud-edge/compose.yaml) uses host networking. Put the internal certificate authority at `deploy/cloud-edge/ca.crt`. Supply `ZC_HOST` as the public hostname, `SIP_IP` for the webphone reverse proxy on port 9443 and `ZC_UPSTREAM_TLS_NAME` as the name on the internal certificate. Preserve the certificate volumes. WebSocket origin checks require the same public hostname.

## Service configuration

- **Mail** — Supply `ZC_SMTP_KEY` through the private web environment file or `deploy/compose/secrets/company-mail.env`. It must encode 32 random bytes in Base64. Retain the existing key for previously encrypted mail settings. Configure SMTP delivery, templates and the sender through the company console. No live mail settings are supplied.
- **Administration assistant** — Configure the managed provider in the gateway. The optional `deploy/compose/optional/admin-assistant.sql` installs the default task only if a single active managed OpenRouter credential exists. Review the model and permissions before enabling it.
- **Recording intelligence** — Enable only for a permitted tenant. Set `RECORDING_AI_TENANT`, an RFC 3339 start time in `RECORDING_AI_FROM`, and the two scorecard IDs in `ZC_INTERNAL_SCORECARD` and `ZC_SERVICE_SCORECARD`. For a new site, use `optional/voice-scorecards.sql` with the three psql variables documented in the file. Existing sites should retain their own scorecard IDs. Use the gateway and tenant settings for provider access, recording policy and processing consent. The selection of eligible calls is tenant-specific.
- **Direct calling** — `ZC_DIRECT_CALL_TENANTS` is a comma-separated list of tenant UUIDs with no spaces. It enables the direct call guard and internal quality hook for selected tenants. `ZC_DIRECT_CALL_LINES` (default 4) is how many direct calls one extension has at a time; `1` gives a second caller a busy tone, as before call waiting.
- **Real-time care** — Set `ZC_CARE_TENANT`, `ZC_CARE_AGENT` and optionally `ZC_CARE_PROFILE` (default `realtime_care`) to match a private, published agent. Configure the gateway live speech route and approved human fallback. Supply `ZC_CARE_AR_QUEUE` and `ZC_CARE_AR_NUMBER` together for the Arabic fallback. Place reviewed mono 24 kHz signed 16-bit PCM clips in `deploy/compose/private/care_audio/`. The filename is the first 24 hex characters of the UTF-8 prompt's SHA-256 followed by `.pcm`. The opening combines disclosure, one space and greeting. Missing audio can prevent the opening. Private agent definitions and recordings stay with the installation.
- **Diagnostics** — SIP capture uses a loopback-only collector. Review access controls and retention before enabling operational use. The repository contains the collectors and schema only.

## Android 1.1

Follow the [signed build instructions](../clients/mobile/README.md). The default client connects to the published ZCC host. Keep the original signing identity and raise the build number for future updates. Put the resulting release at `deploy/compose/private/ZenConnect.apk` for authenticated downloads. Private signing material, release binaries, real QR codes, provider keys, customer records, recordings, logs and database dumps do not belong in Git.

Test on an Android phone with notifications, microphone, lock-screen access and background calling enabled. Check background pickup, dismissal from Recents, locked-screen pickup, two-way media, caller cancellation, decline, sign-out and reboot. Android Force stop requires reopening the app.
