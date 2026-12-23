# Phase 4 release notes: encrypted recordings and trunk passwords, screen recording

What an operator has to know before installing this part of phase 4 over phase 2.

## Before the release

- Make a backup, and check that it restores. Encryption changes every recording file and every trunk password.
- Run `service-keys.sh`. It creates `secrets/recordings.env` and `secrets/trunk-secrets.env` if they are missing and
  never changes existing ones. **Copy both to a safe place away from this host and from the backups now.** Without them
  the recordings cannot be played, and every trunk password has to be typed in again.
- Run `gen-env.sh`, or add `RECORDING_ENCRYPTION=off` and `TRUNK_SECRET_ENCRYPTION=off` to `.env`. An existing install
  stays off, so the release itself changes nothing that is stored.
- A site with its own Compose file must take over these entries from the stock file, or the services start without keys:

| Service | `env_file` | `environment` |
|---------|------------|---------------|
| recordings | `secrets/recordings.env` | `RECORDING_ENCRYPTION` |
| conv-intel | `secrets/recordings.env` | |
| web-admin | `secrets/recordings.env`, `secrets/trunk-secrets.env` | `TRUNK_SECRET_ENCRYPTION` |
| pbx-provisioner | `secrets/trunk-secrets.env` | `TRUNK_SECRET_ENCRYPTION` |

- The console's proxy must accept uploads of 2 MB (the stock nginx does), and `Permissions-Policy`, if the site sets one, must
  allow `display-capture=(self)`.

## Order

1. Migrations 167, 168 and 169. They only add; the running services do not notice.
2. The readers: web-admin, conv-intel, pbx-provisioner, pbx-control. The pbx-provisioner image has a new Python package
   and must be rebuilt. pbx-control restarts, so pick an idle moment, as for every pbx-control release.
3. recordings.
4. Check with everything still off: play an old recording, make a recorded test call and play it, and see that the trunks are
   registered. This is the point to stop if anything is wrong; going back to the old images needs nothing else.

## Switching on

One at a time, with a day in between if you can.

1. **Recordings.** Set `RECORDING_ENCRYPTION=on` and recreate `recordings` alone. Old files are converted in the background.
   Services > Recording and AI > "Encrypted storage" shows how far it is. It needs free space for the largest single
   recording, and reads and writes the whole archive once, so incremental copies of the volume are large that night.
2. **Trunk passwords.** Set `TRUNK_SECRET_ENCRYPTION=on` and recreate pbx-provisioner, then web-admin. The stored passwords are
   converted at the next run of the provisioner. The gateway files do not change, so no line re-registers. Check that the
   settings page counts all of them and that a saved trunk still registers.
3. **Screen recording** is off for every company until an administrator turns it on in Recording and AI. It needs
   recordings to be encrypted. Agents must agree to the notice first. Check local law and staff agreements.

## A new key

Put the new key in front, `k2:<32 random bytes in base64>,k1:<the old one>`, in the file under `secrets/`, and recreate every
service in the table above that reads it. Wait until everything moved: `SELECT count(*) FROM rec_recordings WHERE enc_key_id = 'k1'`,
the same on `rec_screen_parts` with `status = 'ready'`, and for trunks the settings page plus the provisioner's log. Keep the
old key as long as you keep backups from its time. With a standby server, also wait until its next full copy (10 minutes):
until then it can hold files under the old key. The same goes for the plain files after encryption is switched on.

## The way back

1. Set the mode to `decrypt` (not `off`) and recreate the same services. Everything is converted back to plain.
2. Wait until "Encrypted storage" says that encryption was taken back, for each switch.
3. Now the images of the previous release can be installed. The migrations can stay.

With `off` nothing is converted: encrypted recordings stay encrypted, and the previous release cannot play them.
Screen recordings are never stored plain. The previous release does not show them and does not delete them when they are
due, so delete them first if you go back for good. To rescue single recordings without the database:
`docker compose exec recordings /recordings-svc export <path> > call.wav`.

## What changes for users

- Nothing in sound, playback, download, checksums, legal hold or transcripts.
- Administrators see "Encrypted storage" and "Screen recording" on Recording and AI.
- Agents who are covered see a button at the top of the console, with its state at all times. Reviewers see the screen under
  the sound in the call record.
- The desktop app needs the version of this release for sharing the screen. Older versions refuse it; calls are not affected.

## Known limits

- FreeSWITCH's own gateway files contain trunk passwords in plain text, as before. Voicemail and calls still in progress are plain
  files. Backups and dumps from before the switch keep the old content until they expire.
- If an agent closes or reloads the console during a call, up to 15 seconds of the screen are lost, and they have to share again.
- Only a payment pause, a pause or a stop hides the screen. Card numbers typed without one are recorded.
- The mobile apps do not record screens.
