# Continuous integration

Two GitHub Actions workflows run in `khuram2025/zenconnect`:

| Workflow | When | Jobs |
|----------|------|------|
| `.github/workflows/ci.yml` | every pull request, every push to `main` | `service <name>` per service, `secrets scan`, `lint`, `phase 0 data plane`, and `ci-ok` (passes only when all of them pass) |
| `.github/workflows/telephony.yml` | PRs and pushes that touch `deploy/compose/`, `tests/` or `Makefile`; weekly; by hand | Phase 1 telephony checks on a full compose stack; the WebRTC check runs weekly or on request |

`ci-ok` is the one check to require if branch protection is switched on.

## Hooking a service in

Nothing to do if the service follows the usual layout. Every directory `services/<name>/` is
picked up automatically. On a pull request CI checks only the services the PR changes (all of
them when `ci/` or `.github/` change); on `main` it checks every service.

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
ci/check-service.sh <name>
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
