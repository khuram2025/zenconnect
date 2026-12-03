COMPOSE_DIR := deploy/compose
COMPOSE     := docker compose -f $(COMPOSE_DIR)/docker-compose.yml
CHECKS      ?=
P1_CHECKS   ?=
P1B_CHECKS  ?=
P1C_CHECKS  ?=
P1D_CHECKS  ?=
P1E_CHECKS  ?=

.PHONY: up down test test-phase0 test-phase1 test-phase1b test-phase1c test-phase1d test-phase1e ps logs env migrate provision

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

test-phase1b:
	bash tests/phase1b_test.sh $(P1B_CHECKS)

test-phase0:
	bash tests/phase0_test.sh $(CHECKS)

test-phase1:
	bash tests/phase1_test.sh $(P1_CHECKS)

ps:
	$(COMPOSE) ps

logs:
	$(COMPOSE) logs --tail=100
