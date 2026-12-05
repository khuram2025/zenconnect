# Continuous integration

Four GitHub Actions workflows run in `khuram2025/zenconnect`. The repository is private, so
every runner minute counts against the account's Actions allowance: the heavy workflows run
only when their files change.

| Workflow | When | Jobs |
|----------|------|------|
| `.github/workflows/ci.yml` | every pull request, every push to `main` | `discover, secrets scan, lint` (one job), `service <name>` for each service the change touches, `phase 0 data plane` when the data plane, its tests or CI files change, and `ci-ok` (passes only when all of them pass or were skipped) |
| `.github/workflows/telephony.yml` | PRs touching `deploy/compose/` (not migrations), `services/pbx-provisioner`, `services/pbx-control`, the phase 1 tests or SIPp tools; weekly; by hand | Phase 1 telephony checks on a full compose stack (about 8 minutes); the WebRTC check runs weekly or on request |
| `.github/workflows/appliance.yml` | PRs touching `deploy/appliance/`, the compose file or its setup scripts; weekly; by hand | packages the real stack, installs it, runs the phase checks, backs up, wipes, restores (about 15 minutes) |
| `.github/workflows/zenctl.yml` | PRs touching zenctl, its tests or `build-bundle.sh`; by hand | zenctl unit tests and the end-to-end test on a small test stack |

Superseded runs of the same PR are cancelled. Telephony and appliance no longer run again on
`main` after a merge; their weekly run and "Run workflow" cover `main`.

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
