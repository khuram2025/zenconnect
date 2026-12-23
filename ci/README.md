# Continuous integration

GitHub Actions workflows. The build plan's work runs in `khuram2025/zcc` (public, so runner
minutes are free); `ci.yml` runs on every pull request and on pushes to `main`, `integration/**`
and `claude/**` branches. The heavy workflows run only when their files change, on a schedule or
by hand.

| Workflow | When | Jobs |
|----------|------|------|
| `.github/workflows/ci.yml` | every pull request, pushes to `main`, `integration/**`, `claude/**` | `discover, secrets scan, lint` (one job, which also runs the contract check below), `service <name>` for each service the change touches, `phase 0 data plane` when the data plane, its tests or CI files change, and `ci-ok` (passes only when all of them pass or were skipped) |
| `.github/workflows/telephony.yml` | PRs touching `deploy/compose/` (not migrations), `services/pbx-provisioner`, `services/pbx-control`, the phase 1 tests or SIPp tools; weekly; by hand | Phase 1 telephony checks on a full compose stack (about 8 minutes); the WebRTC check runs weekly or on request |
| `.github/workflows/nightly.yml` | every night at 01:41 UTC and by hand (both only once the file is on the default branch); on any push that changes the file | the core suites (one runner) every night and on a push; on Fridays and by hand nearly every script in `tests/` on seven runners side by side, each with the whole stack and mock AI models (see Nightly tests below); one results table on the run's summary page and the results of each check as artifacts |
| `.github/workflows/appliance.yml` | PRs touching `deploy/appliance/`, the compose file or its setup scripts; weekly; by hand | packages the real stack, installs it, runs the phase checks, backs up, wipes, restores (about 15 minutes) |
| `.github/workflows/zenctl.yml` | PRs touching zenctl, its tests or `build-bundle.sh`; by hand | zenctl unit tests and the end-to-end test on a small test stack |

Superseded runs of the same PR are cancelled. Telephony and appliance no longer run again on
`main` after a merge; their weekly run and "Run workflow" cover `main`. GitHub runs scheduled and hand-started
workflows only from the default branch, so until `nightly.yml` is on `main` it runs when a push
changes the file.

`ci-ok` is the one check to require if branch protection is switched on.

## Hooking a service in

Nothing to do if the service follows the usual layout. Every directory `services/<name>/` is
picked up automatically, and so is every client app in `clients/<name>/` (Chrome extension,
Android, desktop), which CI lists as `clients/<name>`. CI checks only the services a PR (or a push to `main`) changes, and
every service when `ci/` or `ci.yml` changes or on a manual run.

Default checks, chosen by the files in `services/<name>/`:

| File | What runs |
|------|-----------|
| `go.mod` | `gofmt -l` must print nothing, `go vet ./...`, `go test -race -count=1 ./...` (Go version from `go.mod`) |
| `package.json` | `npm ci` (or `npm install` without a lock file), then `npm run lint`, `typecheck`, `test`, `build` for each script that exists (Node 22) |
| `pyproject.toml` or `requirements*.txt` | venv, install (`.[test]` or `.[dev]` extras if defined), `ruff check` if ruff is configured, `pytest` if tests exist (Python 3.12) |
| `Dockerfile` | `docker build` of the directory (not pushed; layers cached) |

To run something else, add an executable `services/<name>/ci.sh`. CI then runs only that
script from the service directory (the Docker build still runs). The toolchains above are
installed when their marker file exists, so `ci.sh` can use them.

Run the same checks locally before pushing:

```sh
ci/check-service.sh <name>            # services/<name>
ci/check-service.sh clients/<name>    # a client app
```

Tests must not need network services that are not started by the test itself, must not
need secrets, and must finish in under 30 minutes. If a service needs PostgreSQL or NATS in
its tests, start them from the test (testcontainers or `docker run`) or ask for a shared
job here.

## Contract check

`ci/check-contracts.sh` runs in the first job of `ci.yml` and fails the build when a change
breaks an agreement between services:

- every `services/*/openapi.yaml` must lint without errors (Redocly CLI, `minimal` rules; the
  version is pinned in the script). A spec that no longer parses or has broken references fails.
- migrations in `deploy/compose/migrations/` must be named `NNN_name.sql` with unique numbers,
  and drafts in `docs/migrations-draft/` must not take a number already used.
- service identity (ADR 0025): no code or compose file may use the removed shared
  `AI_GATEWAY_TOKEN`; every service that calls the AI gateway must get its own signing key and
  gateway URL, and the gateway must keep `AUTH_BOUND_KEYS`.
- limits that only add up across services (`ci/check-limits.mjs`, also runs alone with just Node): the
  database pools of all services plus tools must fit `max_connections` with 10% to spare, and that many
  connections must fit the database's memory limit; the session store must refuse writes when full
  (`noeviction`), never remove a sign-in. A new service with a database login must cap its pool.

Run it locally with `ci/check-contracts.sh` (needs Node and PyYAML).

## Nightly tests

`tests/nightly.list` gives every `tests/*_test.sh` a runner (shard), a time limit and the checks to run, or a
reason to stay out. The contract check fails when a script is missing from it, so a new script cannot be
forgotten. `ci/nightly.sh` reads the list for the workflow; `ci/nightly.sh check` needs only Bash.

Suites marked `proven` have passed on a GitHub runner; when one fails or does not run, the night is red.
Suites marked `trial` were written for the development server and have not passed on a runner yet: their
failures are in the summary with their FAIL lines but do not turn the night red. Change a suite to `proven`
after its first green night, and give one that can never pass there a reason instead of a shard.

To run some by hand: Actions, "nightly", Run workflow, suites `phase1d phase2o`. Only the runners those suites
need are started.

The telephony and nightly runs show the names of the checks, their results and which containers are not well, in the job
log and in the artifacts. `ci/safe-output.sh` drops everything else: SIP messages, service logs, addresses, long numbers,
ids and secrets. So write what a check found as words and `key=value` (`rc=1 frames=120/250`). For the full output, run
the script on a test server, with `SIPP_DEBUG=1` for the SIP traces of phase 1 and 1g.

## Screen checks (web-admin)

`services/web-admin/ci.sh` builds the console and then runs `e2e/design-system.e2e.ts` against
the public `/design-system` gallery in headless Chromium: axe (WCAG 2.1 A and AA) in light and
dark at 320, 768 and 1440 px, no sideways overflow, keyboard use of the segmented control and
table sorting, and a pixel comparison with the baselines in `e2e/visual/`. More than 5 % of
pixels changed (`DS_MAX_DIFF`) fails the build; the new screenshots are written to
`e2e/visual/.actual/` and uploaded as the job's `screens-...` artifact. Fonts are bundled
(Inter, Noto Sans Arabic, JetBrains Mono), so only font smoothing differs between machines. After an intended visual change, refresh the baselines with
`UPDATE_BASELINE=1 npx tsx e2e/design-system.e2e.ts` and commit them with the change.

## Secrets scan

`gitleaks` scans the history of the commit under test (on a PR, `main` plus the PR) with `.gitleaks.toml` (default rules; `.env.example`
placeholders such as `change-me` are allowed) and prints findings redacted.
`ci/check-forbidden-files.sh` fails if a `.env`, private key, certificate, generated SIP
credentials file, signing key or appliance backup is tracked.
Made-up credentials in `*_test.go` files and `testdata/` directories are allowed. If gitleaks
flags another fixture that is not a real secret, add a narrow `[[allowlists]]`
entry to `.gitleaks.toml` in the same PR and say why. If it flags a real secret, rotate it;
removing it from the branch is not enough.

## Phase tests in CI

Phase 0 runs checks a-e on the runner (f and g check the dev VM host: ufw and
unattended-upgrades). Phase 1 runs `P1_CHECKS` from `telephony.yml` with `SIP_IP` set to the runner's address
and SIPp 3.7.7 built from source (cached), the same version as the dev VM. Today that is
`edge tls tenant xtenant register srtp`; the call checks (`echo rtpengine topo ext cdr
voicemail conf`) still fail on runners and join the list once they pass there. Run other checks by hand from the Actions tab
("telephony" -> Run workflow -> checks).
