COMPOSE_DIR := deploy/compose
COMPOSE     := docker compose -f $(COMPOSE_DIR)/docker-compose.yml
CHECKS      ?=
P1_CHECKS   ?=

.PHONY: up down test test-phase0 test-phase1 ps logs env

env:
	bash $(COMPOSE_DIR)/gen-env.sh

up: env
	$(COMPOSE) up -d --build --wait --wait-timeout 240
	$(COMPOSE) ps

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
