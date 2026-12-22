COMPOSE_DIR := deploy/compose
COMPOSE     := docker compose -f $(COMPOSE_DIR)/docker-compose.yml
CHECKS      ?=
P1_CHECKS   ?=
P1B_CHECKS  ?=
P1C_CHECKS  ?=
P1D_CHECKS  ?=
P1E_CHECKS  ?=
P1L_CHECKS  ?=
P1M_CHECKS  ?=
P1N_CHECKS  ?=
P1O_CHECKS  ?=

.PHONY: up down test test-phase0 test-phase1 test-phase1b test-phase1c test-phase1d test-phase1e test-phase1l test-phase1m test-phase1n test-phase1o test-phase1p test-phase2a test-phase2b test-phase2c test-phase2d test-phase2e test-phase2f test-phase2g test-phase2h test-phase2i test-phase2j test-phase2k test-phase2l test-phase2m test-phase2n test-phase2p test-kb-scale test-phase2q test-phase2r test-phase4a test-phase6a test-phase2o test-phase4b test-phase2w test-phase3a test-phase3b test-phase2s test-phase2t test-phase3c test-phase5a test-phase6c test-phase6d test-phase4c test-phase4d test-phase5b test-phase2u test-phase2v test-phase6e test-phase6f test-phase6g test-phase6h test-phase6i test-phase6j test-phase6k test-phase6l test-phase6m test-phase6n test-phase6o test-phase7a test-phase7b test-phase9a test-phase9c test-journeys test-load test-rollout test-pair ps logs env migrate provision demo demo-reset demo-remove demo-status test-demo

env:
	bash $(COMPOSE_DIR)/gen-env.sh

# Data plane first, then schema + tenants, then telephony (which needs both).
up: env
	$(COMPOSE) up -d --build --wait --wait-timeout 240 postgres valkey nats
	bash $(COMPOSE_DIR)/migrate.sh
	python3 $(COMPOSE_DIR)/provision.py
	bash $(COMPOSE_DIR)/certs.sh
	bash $(COMPOSE_DIR)/acd-dev-keys.sh
	bash $(COMPOSE_DIR)/web-admin-keys.sh
	bash $(COMPOSE_DIR)/service-keys.sh
	$(COMPOSE) up -d --build --wait --wait-timeout 240
	bash $(COMPOSE_DIR)/web-admin-seed.sh
	$(COMPOSE) ps

migrate:
	bash $(COMPOSE_DIR)/migrate.sh

# Seed dev tenants from deploy/compose/tenants.json (keeps existing passwords); pbx-provisioner re-renders.
provision:
	python3 $(COMPOSE_DIR)/provision.py

down:
	$(COMPOSE) down

# make test                          -> Phase 0 + Phase 1 suites
# make test-phase0 CHECKS="b d"      -> selected Phase 0 checks
# make test-phase1 P1_CHECKS="flood" -> selected Phase 1 checks
test:
	@bash tests/phase0_test.sh; r0=$$?; echo; bash tests/phase1_test.sh; r1=$$?; echo; \
	 bash tests/phase1b_test.sh; r2=$$?; echo; bash tests/phase1c_test.sh; r3=$$?; echo; \
	 bash tests/phase1d_test.sh; r4=$$?; echo; bash tests/phase1e_test.sh; r5=$$?; exit $$((r0 | r1 | r2 | r3 | r4 | r5))

# media gateway, AI routing, PCI, recordings (writes tests/output-phase1c-media.json with the measurements)
test-phase1c:
	bash tests/phase1c_test.sh $(P1C_CHECKS)

# outbound dialing (call.cmd.dial over the lab loopback trunk), AMD, the dialer service
test-phase1d:
	bash tests/phase1d_test.sh $(P1D_CHECKS)

# SIP trunks and DIDs (ADR 0014) against a SIPp carrier
test-phase1e:
	bash tests/phase1e_test.sh $(P1E_CHECKS)

# an AI voice agent answers a phone number: IVR -> voice agent -> tool call -> queue handover (build plan P0-10)
test-phase1l:
	bash tests/phase1l_test.sh $(P1L_CHECKS)

test-phase1m:
	bash tests/phase1m_test.sh $(P1M_CHECKS)

test-phase1n:
	bash tests/phase1n_test.sh $(P1N_CHECKS)

# Service identity (ADR 0025): own short-lived tokens, subject binding, rotation without a gateway restart.
test-phase1o:
	bash tests/phase1o_test.sh $(P1O_CHECKS)

test-phase1p:
	bash tests/phase1p_test.sh

test-phase2a:
	bash tests/phase2a_test.sh

test-phase2b:
	bash tests/phase2b_test.sh

test-phase2c:
	bash tests/phase2c_test.sh

test-phase2d:
	bash tests/phase2d_test.sh

test-phase2e:
	bash tests/phase2e_test.sh

# AI handover brief (P2-06): brief on the bus, ACD queue from the handover, console call detail
test-phase2f:
	bash tests/phase2f_test.sh

# Topics and signals (P2-14): managed list, previous period, hourly surge check (waits up to 6 min)
test-phase2g:
	bash tests/phase2g_test.sh

# Every conversation scored (P2-13): post-call QA, coverage, agreement, mood from customer words
test-phase2h:
	bash tests/phase2h_test.sh

# Guardrails on the running AI gateway (P2-05); the red-team corpus itself runs in CI
test-phase2i:
	bash tests/phase2i_test.sh

# Integrations page backend (P3-11): a broken connection turns red within a minute
test-phase2j:
	bash tests/phase2j_test.sh

# Satisfaction surveys (P1-03): chat question and answer, STOP, AI call scored, report matches
test-phase2k:
	bash tests/phase2k_test.sh

# Customer 360 card (P1-08): card by number/e-mail, merge and undo with audit, timing, access
test-phase2l:
	bash tests/phase2l_test.sh

# Wrap-up at hang-up (P2-12): draft within 5 s, outcome + reason lists, edited share, report
test-phase2m:
	bash tests/phase2m_test.sh

test-phase2n:
	bash tests/phase2n_test.sh

# Knowledge base (P2-08, migrations 086-087): formats, drafts, scope, 200-question eval, isolation.
test-phase2p:
	bash tests/phase2p_test.sh

# Knowledge search with a large synthetic knowledge base (migration 119; ADR 0028 s7). KB_SCALE sections.
KB_SCALE ?= 20000
test-kb-scale:
	cd services/conv-intel && KB_SCALE=$(KB_SCALE) go test ./internal/itest/ -run TestKnowledgeAtScale -v -count=1 -timeout 30m

test-phase2q:
	bash tests/phase2q_test.sh

test-phase2r:
	bash tests/phase2r_test.sh

# AI agents in messaging and the Inbox (P4-03/04/05/07): registry agent, confirm then act on the sandbox,
# audit rows, resolved by AI, pause within 1 s, take over and release, live inbox, access
test-phase4a:
	bash tests/phase4a_test.sh

# Enterprise hardening (P6-03/04/09/13): status and metrics, 20+ alert rules, central logs with redaction,
# support bundle without secrets, failed backup alert, licence grace, settings history revert, export check
test-phase6a:
	bash tests/phase6a_test.sh $(CHECKS)

# Durable voice sessions (P2-07): voice runtime killed or frozen mid-call -> caller queued within 3 s, brief recovered
test-phase2o:
	bash tests/phase2o_test.sh

# AI agent campaigns on the lab trunk (P4-08, P4-11, P4-13, P4-14): disclosure, consent, CRM record per attempt, overview
test-phase4b:
	bash tests/phase4b_test.sh

# AI usage, daily budgets and AI agent evaluations (P2-19, P2-18, P2-02; migration 095, ADR 0033).
test-phase2w:
	bash tests/phase2w_test.sh

# Integrations platform (P3-10, P3-14): custom REST actions, allow-list, write queue through a 10-minute outage.
test-phase3a:
	bash tests/phase3a_test.sh

# Public API (P3-13): API keys, callbacks from an outside script, signed webhooks, revocation within 60 s.
test-phase3b:
	bash tests/phase3b_test.sh

# Ask your contact center (P2-16): 100 questions on the Northwind demo, sources, queries that reopen, access,
# audit. CHECKS=target for the 85% bar (needs the model planner).
test-phase2s:
	bash tests/phase2s_test.sh $(CHECKS)

test-phase2t:
	bash tests/phase2t_test.sh $(CHECKS)

test-phase2u:
	bash tests/phase2u_test.sh $(CHECKS)

test-phase2v:
	bash tests/phase2v_test.sh $(CHECKS)

test-phase3c:
	bash tests/phase3c_test.sh $(CHECKS)

test-phase5a:
	bash tests/phase5a_test.sh $(CHECKS)

test-phase6c:
	bash tests/phase6c_test.sh $(CHECKS)

test-phase6d:
	bash tests/phase6d_test.sh $(CHECKS)

test-phase6e:
	bash tests/phase6e_test.sh $(CHECKS)

test-phase6f:
	bash tests/phase6f_test.sh $(CHECKS)

test-phase6g:
	bash tests/phase6g_test.sh $(CHECKS)

test-phase6h:
	bash tests/phase6h_test.sh $(CHECKS)

test-phase6i:
	bash tests/phase6i_test.sh $(CHECKS)

test-phase6j:
	bash tests/phase6j_test.sh $(CHECKS)

test-phase6k:
	bash tests/phase6k_test.sh $(CHECKS)

test-phase6l:
	bash tests/phase6l_test.sh $(CHECKS)

# First-run checklist (P6-10): Getting started worked out from what a throwaway company has set up.
test-phase6m:
	bash tests/phase6m_test.sh

# Audit receipts (ADR 0027 s5): the outside copy exposes a chain rewritten from scratch, in a throwaway company.
test-phase6n:
	bash tests/phase6n_test.sh

test-phase6o:
	bash tests/phase6o_test.sh

test-phase7a:
	bash tests/phase7a_test.sh $(CHECKS)

test-phase7b:
	bash tests/phase7b_test.sh $(CHECKS)

# Live wallboard board on the Northwind demo, read only (tests/phase9a_test.sh)
test-phase9a:
	bash tests/phase9a_test.sh $(CHECKS)

# Call intelligence calls list and call record on the Northwind demo (read only).
test-phase9c:
	bash tests/phase9c_test.sh $(CHECKS)

# Team page, Teams-style: teams, channels, threads, Activity, Saved (migrations 133-134; throwaway companies)
.PHONY: test-phase9g
test-phase9g:
	bash tests/phase9g_test.sh $(CHECKS)

# Calls > Recordings library, filters, totals and waveform (throwaway company)
.PHONY: test-phase9e
test-phase9e:
	bash tests/phase9e_test.sh $(CHECKS)

# P7-01: the 12 acceptance journeys (JOURNEYS="1 9" for some); report in $$JOURNEY_OUT or /tmp/zen_journeys.*
test-journeys:
	bash tests/journeys_test.sh $(JOURNEYS)

test-phase4c:
	bash tests/phase4c_test.sh $(CHECKS)

test-phase4d:
	bash tests/phase4d_test.sh $(CHECKS)

test-phase5b:
	bash tests/phase5b_test.sh $(CHECKS)

test-phase1b:
	bash tests/phase1b_test.sh $(P1B_CHECKS)

test-phase0:
	bash tests/phase0_test.sh $(CHECKS)

test-phase1:
	bash tests/phase1_test.sh $(P1_CHECKS)

# Only on a test system of its own: these fill the machine with calls, or restart and switch off the phone system.
# They refuse to start without the word below, e.g. LOAD_TEST_ISOLATED=yes make test-load ARGS="--levels 50,100".
test-load:
	python3 tests/load/calls.py $(ARGS)

test-rollout:
	bash tests/rollout_test.sh $(CHECKS)

# Two servers and a witness on one machine; needs root and PAIR_TEST_ISOLATED=yes.
test-pair:
	bash deploy/appliance/test/pair.sh $(STEPS)

ps:
	$(COMPOSE) ps

logs:
	$(COMPOSE) logs --tail=100

# Northwind Demo company (deploy/demo, build plan P0-04): made-up people, customers, orders and six
# months of history, for sales demos. `make demo` (first time, or after an update) applies migrations,
# seeds the company and starts its mock order system; `make demo-reset` puts it back to a clean state
# (under 5 minutes); `make demo-remove` deletes it. Sign-ins: deploy/compose/secrets/northwind-logins.txt.
demo: migrate demo-reset
	$(COMPOSE) --profile demo up -d --wait --wait-timeout 120 demo-orders

demo-reset:
	python3 deploy/demo/northwind.py reset

demo-remove:
	python3 deploy/demo/northwind.py remove
	$(COMPOSE) --profile demo rm -sf demo-orders

demo-status:
	python3 deploy/demo/northwind.py status

test-demo:
	bash tests/demo_test.sh
