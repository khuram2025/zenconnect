# ADR 0036: Moving a company over from 3CX or Genesys

- Status: Proposed (improvement plan Phase 6)
- Date: 2026-12-22
- Owner: `services/web-admin` (`server/src/switchover`, `server/src/routes/switchover.ts`, table `system_imports`)
- Migration: `173_system_imports.sql`
- Builds on: ADR 0005 (queues), the IVR flow format `zenconnect.ivr/v1` in `services/ivr-studio`

## Context

Offices replacing 3CX are the first customers. Typing in extensions, queues and menus by hand is slow and is
where mistakes are made. A company must be able to bring them over from files, and see what will happen first.

## Decision

### 1. Files, never a connection

The administrator uploads files exported from the old system. ZenConnect never signs in to 3CX or Genesys and
asks for no password of theirs. Passwords, voicemail PINs and SIP secrets in the files are dropped while
reading: they are not stored, shown or logged. The files themselves are not kept, only what was read from them.

| Format | What is read | How far it is checked |
|---|---|---|
| 3CX users (CSV) | people | Column names from posts on 3CX's community site |
| 3CX users, queues, ring groups, digital receptionists (JSON) | everything we move | Field names from 3CX's published version 20 API description |
| Genesys Cloud provider export (`.tf.json`) | people, queues, groups | Field names from the provider's published documentation |
| Genesys people (CSV) | people | Column list Genesys publishes for importing people |
| Genesys Architect flow (YAML) | menus and transfers | Built from published sample flows |

**None of the five has been tried with a file from a real system.** The upload screen says so next to each
format. The tests use made-up files (`server/test/fixtures/switchover`).

### 2. A preview that writes nothing to the phone system

`POST /tenants/:tid/switchover` reads the files and stores what it understood in `system_imports`. Nothing else
is written. The preview lists every person, queue, group and menu with the number it will get, what is new, what is
already here (skipped), what clashes, and what is not moved and why. The administrator can untick items or type
another number; each change gives a new preview.

`POST .../apply` must name the revision of the preview that was on screen. The preview is worked out again at
that moment, and if anything changed since (a colleague took a number, for example) the answer is 409 and
nothing is written.

### 3. Applying goes through the normal doors

People and ring groups are written in web-admin's database transaction, one savepoint for each item. Queues go
through the ACD service and menus through ivr-studio, with the administrator's own company and role, so every rule
and check those services have still applies. The order is people, queues, menus, ring groups, then where each
queue sends a call nobody answers, because each step points at the one before it.

An item that fails does not undo the others: it is reported with its reason and the import can be run again,
which only does what is still missing. **There is no undo button.** Items are removed one at a time on their own pages.

### 4. A checklist for what a file cannot do

After an import, the page shows the steps that remain: give people their sign-in, connect phones, listen to
menus, business hours, phone lines, test calls, moving numbers, and switching the old system off last.

## Not moved

Skills and languages of agents, roles and departments, opening hours and holidays, music and recordings, trunks and
inbound rules, call history, 3CX backup files, Genesys logic, data actions and bots. Each one found in a file
is listed in the preview; the others are on the checklist.

## Consequences

- A company can see the result of a move before agreeing to it, and repeat it safely.
- A real export may use a column or field we did not expect. The reader then reports the file as not
  understood or lists the item as not moved; it does not guess. The first real customer file should be used
  to correct the readers, with names and numbers replaced before it becomes a fixture.

## Test

`server/test/switchover-read.test.ts` (readers, preview, generated menus against ivr-studio's own checker),
`server/test/switchover.test.ts` (database, roles, companies, changed preview, repeat) and
`e2e/move-over.e2e.ts` (the page).
