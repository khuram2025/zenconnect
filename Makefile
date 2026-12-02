COMPOSE_DIR := deploy/compose
COMPOSE     := docker compose -f $(COMPOSE_DIR)/docker-compose.yml
CHECKS      ?=

.PHONY: up down test ps logs env

env: $(COMPOSE_DIR)/.env

$(COMPOSE_DIR)/.env:
	bash $(COMPOSE_DIR)/gen-env.sh

up: env
	$(COMPOSE) up -d --wait --wait-timeout 180
	$(COMPOSE) ps

down:
	$(COMPOSE) down

# make test                 -> all checks
# make test CHECKS="b d"    -> only the listed checks
test:
	bash tests/phase0_test.sh $(CHECKS)

ps:
	$(COMPOSE) ps

logs:
	$(COMPOSE) logs --tail=100
