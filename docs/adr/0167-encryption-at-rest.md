# ADR 0167: Call recordings and trunk passwords stored encrypted

- Status: Accepted for the build (improvement plan, phase 4)
- Date: 2026-12-22
- Owner: `services/recordings` (files), `services/web-admin` and `services/pbx-provisioner` (trunk passwords);
  migrations `167_recording_encryption.sql` and `168_trunk_secret_encryption.sql`
- Changes: ADR 0021 ("not done: encryption of files at rest"), ADR 0014 section 2 (trunk passwords stored as-is)
- Numbered after its first migration, so it cannot collide with the ADRs of other threads

## Context

Recordings were plain WAV files and trunk passwords plain text in the database. Somebody with a copy of the disk, a
backup or a database dump could listen to every call and place calls on the company's lines. Disk encryption
protects a stolen disk, not a copied file or dump.

## Decision

### 1. One switch each, with a way back

`RECORDING_ENCRYPTION` and `TRUNK_SECRET_ENCRYPTION` take `off`, `on` or `decrypt`.

| Mode | New | Already stored | Reading |
|------|-----|----------------|---------|
| `off` | plain | left as it is | both forms |
| `on` | encrypted | converted in the background | both forms |
| `decrypt` | plain | converted back to plain | both forms |

Every reader always takes both forms, so changing the mode never makes something unreadable. `decrypt` is the way
back to a release that knows nothing of encryption: wait until the settings page shows nothing left, then go back.
New installs start `on`, existing ones stay `off` until their operator switches (`gen-env.sh`, `on-if-new`).

### 2. Keys

`RECORDING_KEYS` and `TRUNK_SECRET_KEYS` hold `id:base64,id:base64` (32 bytes each), from `secrets/recordings.env`
and `secrets/trunk-secrets.env`. The first key encrypts, all of them decrypt. For a new key: put it in front, restart,
wait until everything moved, remove the old one. Keys are never in the database, the console, logs or events; only
the key's id is stored. **Without the keys the recordings and trunk passwords are lost**, so they belong in a safe place
away from the backups they protect.

### 3. Recording files

- AES-256-GCM. Each file has its own random key, stored in the file's head encrypted with the ring key. The content is
  sealed in parts of 64 KB, so playback can start anywhere without reading the whole file.
- A part's position and whether it is the last one are bound into it, and the head is bound to the file's path. A cut,
  reordered, swapped or altered file is refused (422 `recording_damaged`), never played in part. A missing key is
  another answer (503 `recording_locked`).
- The file keeps its name and path. `rec_recordings.sha256` stays the checksum of the sound, so "Verify" and
  evidence taken before the change stay valid; `enc_key_id` says how the file is stored.
- FreeSWITCH writes plain audio during the call. The recordings service encrypts the file once it is finished:
  it writes a new file beside it, reads it back, compares the checksum, then renames it over the old one. A crash
  at any point leaves one complete file. A plain file whose checksum does not match the index is left alone and reported.
- The index can be newer than the files: a standby copies the database at once, but notices a converted file only with
  its full copy, as the file keeps its time but for less than a millisecond (a returning server sends back what is newer;
  that little tells the standby a file under a new key from the old one, which has the same size). So the service
  compares every row with the head of its file at the start and every hour, and those of the last day every minute. The
  row follows the file, and the file is converted again. After a start the settings page counts only files that were
  looked at. A plain file in place of an encrypted one is encrypted even when it is not the one noted; "Verify" still says so.
- The worker rests three times as long as it works, so an old archive is converted without slowing calls.
- `recordings-svc export <path>` writes one recording as plain audio without the database, for a restore.
- The format is implemented three times (Go in recordings and conv-intel, TypeScript in web-admin) and all three are
  tested on the same file, `services/recordings/internal/recfile/testdata/vector.json`.

### 4. Trunk passwords

- Stored as `zcsec1:<key id>:<nonce, ciphertext and tag>` (AES-256-GCM), bound to the company and the trunk, so a
  value copied to another trunk does not open.
- web-admin seals before it calls `set_trunk_secret()`; the database never sees the plain password. pbx-provisioner
  opens it for the gateway file, and converts old ones with `reseal_trunk_secret(trunk, old, new)`, which changes a
  password only if it is still the one that was read: a password saved in the meantime wins.
- A password that cannot be opened (missing key) is logged by trunk id and its gateway file stays as it was: a key
  mistake must not take a working line down.
- Administrators see how many are encrypted (`GET /tenants/{tid}/trunks/password-encryption`), never a password.

## What this does not cover

- The gateway files FreeSWITCH reads hold the trunk password in plain text, as digest sign-in needs it. They are
  on the phone system's volume, readable by it alone.
- The sound of a call that is still running, and voicemail, are plain files. Subscriber SIP hashes are unchanged.
- Backups, database dumps and write-ahead logs made before the switch still hold the old content.
- Whoever has both the server's `secrets/` folder and its disk can read everything.
