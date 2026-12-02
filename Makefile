COMPOSE_DIR := deploy/compose
COMPOSE     := docker compose -f $(COMPOSE_DIR)/docker-compose.yml
CHECKS      ?=
P1_CHECKS   ?=

.PHONY: up down test test-phase0 test-phase1 ps logs env migrate provision

env:
	bash $(COMPOSE_DIR)/gen-env.sh

# Data plane first, then schema + tenants, then telephony (which needs both).
up: env
	$(COMPOSE) up -d --build --wait --wait-timeout 240 postgres valkey nats
	bash $(COMPOSE_DIR)/migrate.sh
	python3 $(COMPOSE_DIR)/provision.py
	$(COMPOSE) up -d --build --wait --wait-timeout 240
	$(COMPOSE) ps

migrate:
	bash $(COMPOSE_DIR)/migrate.sh

# Re-run after editing deploy/compose/tenants.json (keeps existing passwords).
provision:
	python3 $(COMPOSE_DIR)/provision.py

down:
	$(COMPOSE) down

# make test                          -> Phase 0 + Phase 1 suites
# make test-phase0 CHECKS="b d"      -> selected Phase 0 checks
# make test-phase1 P1_CHECKS="flood" -> selected Phase 1 checks
test:
	@bash tests/phase0_test.sh; r0=$$?; echo; bash tests/phase1_test.sh; r1=$$?; exit $$((r0 | r1))

test-phase0:
	bash tests/phase0_test.sh $(CHECKS)

test-phase1:
	bash tests/phase1_test.sh $(P1_CHECKS)

ps:
	$(COMPOSE) ps

logs:
	$(COMPOSE) logs --tail=100
