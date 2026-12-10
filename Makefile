ENV_FILE ?= .env
COMPOSE_FILE ?= docker-compose/compose-local.yml

.PHONY: start-dev start-prod local-infra-up local-infra-down \
        local-infra-restart autogenerate-migrations migrations-up \
        migrations-down seeds-up check-integration-db test-int localpipe

start-dev:
	node --env-file=$(ENV_FILE) ./node_modules/@nestjs/cli/bin/nest.js start --watch

start-prod:
	node --env-file=$(ENV_FILE) dist/main.js

local-infra-up: check-integration-db
	docker compose --env-file $(ENV_FILE) -f $(COMPOSE_FILE) up -d --wait
	$(MAKE) migrations-up
	$(MAKE) seeds-up

local-infra-down:
	docker compose --env-file $(ENV_FILE) -f $(COMPOSE_FILE) down

local-infra-restart: local-infra-down local-infra-up

autogenerate-migrations:
	node --env-file=$(ENV_FILE) --import tsx ./node_modules/typeorm/cli.js migration:generate migrations/$(name) -d migrations/config/data-source.ts

migrations-up:
	node --env-file=$(ENV_FILE) --import tsx ./node_modules/typeorm/cli.js migration:run -d migrations/config/data-source.ts

migrations-down:
	node --env-file=$(ENV_FILE) --import tsx ./node_modules/typeorm/cli.js migration:revert -d migrations/config/data-source.ts

check-integration-db:
	node --env-file=$(ENV_FILE) --import tsx --input-type=module -e "import { assertIntegrationDatabase } from './test/shared/testing/integration-database.js'; assertIntegrationDatabase()"

seeds-up:
	node --env-file=$(ENV_FILE) --no-warnings --import tsx seeds/seed-runner.ts

test-int:
	node --env-file=$(ENV_FILE) ./node_modules/vitest/vitest.mjs run --config vitest.config.integration.ts $(FILES)

localpipe:
	npm run build && npm run lint && make test-int
