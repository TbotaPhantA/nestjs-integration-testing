# AGENTS.md

## Quick commands

- `make start-dev` — dev server (uses `--env-file=.env`, loads env vars itself, not via dotenv)
- `make local-infra-up` — start Postgres, run migrations, seed data
- `make local-infra-down` — stop Postgres
- `make local-infra-restart` — full restart
- `npm test` — unit tests only (`*.spec.ts`)
- `npm run test:integration` — integration tests (`*.integration-spec.ts`), requires running Postgres
- `npm run lint` — oxlint (not ESLint)
- `npm run format` — prettier (single quotes, trailing commas)
- `npm run build` — nest build, output to `dist/`
- `make test-int` — run all integration tests (equivalent to `npm run test:integration`, but loads env via `--env-file=.env`); requires running Postgres. Filter to specific file(s) with `FILES`, e.g. `make test-int FILES="test/integration/inventory/products-controller/products.integration-spec.ts"`

## Architecture

- **NestJS + Fastify** (not Express) — app listens on `config.port` (default `4444` from `.env`)
- **TypeORM + Postgres** — single DB, entities in `src/inventory/entities/`, migrations in `migrations/`
- **CLS Transactional** (`nestjs-cls` + `@nestjs-cls/transactional-adapter-typeorm`) — provides `TransactionHost` for programmatic transactions
- **Event sourcing on entities** — `ProductEntity` accumulates `#uncommittedEvents` (private field) via domain methods, exported via `exportEvents()` after insertion
- Single domain module: `InventoryModule` in `src/inventory/`
- Infrastructure/shared code lives in `src/shared/infra/`

## Critical import convention

All `.ts` files import with `.js` extensions — required by `moduleResolution: "nodenext"` + ESM (`"type": "module"` in package.json). Writing `import { x } from './foo.js'` for `./foo.ts` is correct. Importing `.ts` directly will break.

## Integration test conventions

- Integration tests live in `test/integration/` and use `*.integration-spec.ts` naming
- They use a **separate vitest config** (`vitest.config.integration.ts`) from unit tests; no setup files are registered — assertions rely on the native vitest `expect`
- Spin up the app with `const testApp = createTestSuite({ freezeDate?: string })` from `test/shared/testing/test-suite.ts`; call `await testApp.teardown()` in `afterAll`
- **Write tests** (mutating DB) use `it.concurrent` and wrap the body in `isolateInTransaction(async () => {...}, txHost)` from `test/shared/utils/isolateInTransaction.ts` — the body runs inside a DB transaction that rolls back, preventing test pollution. Fetch the context with `await testApp.context()` which returns `{ app, txHost, now }`
- **Read-only tests** (asserting against committed seed rows) use `it.concurrent` and fetch the context with `await testApp.context()`
- Concurrency is opt-in: wrap a block in `describe.concurrent`. Each running file owns an app and connection pool. Vitest schedules files and concurrent cases; pools cap database connections, and concurrent writes to the same seed row can still serialize
- Pass `poolSize` to `createTestSuite({ freezeDate?, poolSize? })` to size a particular file's pool without mutating `DB_POOL_SIZE`. Files that omit it use the configured pool size
- `freezeDate` fakes `Date` for the whole file (one frozen clock). Tests derive expected timestamps from the `now` in the testApp context; fixtures carry UTC instants
- Write flows that **modify a seeded row** must freeze at an instant *distinct* from the fixture's — meeting the seed's timestamp makes TypeORM regenerate the update-date as real time. `re-describe` therefore freezes at `2000-01-02` while the seed carries `2000-01-01`
- HTTP calls use typed methods on the test `app` (e.g. `app.create(dto).expectStatus(HttpStatus.CREATED)`). The harness composes endpoint groups such as `productEndpoints` from `test/shared/clients/products.client.ts`; use `app.inject(...)` for raw requests
- Assert the HTTP response, persisted row (`expectProductInDB({ txHost, id })`), and event history (`expectEventHistory({ txHost, aggregateId })`) separately. The event expectation compares the complete list in `messageId` order, ignoring generated IDs. The default product seed starts without events, so a single write expects `[expectedEvent]` and a no-op expects `[]`
- Committed seed rows are a deliberate, Rails-fixtures-style pattern: `findById`-style reads reference `ProductEntityBuilder[ProductFixtureNames.DEFAULT_PRODUCT].result` whose deterministic `id` is `hashInt2(fixtureName)`. Seeding stays a dev-ops prerequisite (`make local-infra-up` / `make seeds-up`)

## Test fixtures

- Fixture names + hashed ids live **on the entity builders**: `ProductFixtureNames` (a `const` object + union type) and static getters (e.g. `ProductEntityBuilder[ProductFixtureNames.DEFAULT_PRODUCT]`) are declared in `test/shared/fixtures/builders/inventory/entities/productEntity.builder.ts`; the getter returns `defaultAll().with({ id: hashInt2(fixtureName).toString() })`
- Builders live in `test/shared/fixtures/builders/inventory/` — builder pattern using `InjectionBuilder<T>` with `.with({...})` and `.omit(...)` methods; every factory is a `defaultAll()` method and returns a fresh builder; `inject(value)` (from `test/shared/utils/injectionBuilder.ts`) wraps an existing value back into a builder for tweaks
- Builder defaults carry the placeholder id `'1'`; fixture getters override it with `hashInt2(fixtureName)` (`fixtures/hashes/hashInt2.ts` — the only file left under root `fixtures/`)
- Access the final value via `.result` on the builder (e.g. `ProductEntityBuilder[ProductFixtureNames.DEFAULT_PRODUCT].result.id`); each `.defaultAll()`/getter access returns a new builder so `.with(...)` never leaks state
- `seeds/fixtures/products.ts` and integration tests consume the same builder getters, keeping dev seeding and test fixtures in one place — there is no separate registry (`defineFixtures` was removed)
- Seeding (`seeds/seed-runner.ts`) inserts each seed row with an explicit column list (`.insert().into(entity, columns)`) so the deterministic `id` is written — TypeORM 1.1.1 `save()`/`upsert()` strip generated `@PrimaryGeneratedColumn` values on insert — and uses `.orUpdate(overwriteColumns, conflictTarget)`; re-running `make seeds-up` **overwrites** seeded rows back to fixture defaults
- Entity builders only carry fixture-name getters; DTO builders expose `defaultAll()` only — expected values in tests are built via `*Builder.defaultAll().with({...})`
- Default fixtures provide the baseline. Keep corresponding fields aligned across related entity and DTO fixtures so seeded specs only need to override the fixture ID and scenario-specific fields.
- `test/shared/fixtures/builders/inventory/dto/errorResponseBody.builder.ts` — builds the error payload shape (`{ statusCode, message, error }`) for unhappy-path assertions; product endpoint methods return plain parsed JSON for HTTP >= 400, so the body can be compared with this builder's `.result`

## Database / migrations

- `.env` is gitignored. Use a disposable PostgreSQL instance, `DB_NAME=nestjs-integration-testing` (or `nestjs-integration-testing-<suffix>`), and leave `DB_SYNCHRONIZE` disabled
- `make autogenerate-migrations name=X` generates a migration diff from the live DB
- `make migrations-up` / `make migrations-down` to apply/revert
- `DB_POOL_SIZE=2` in `.env` is intentionally low for test isolation — do not increase without understanding parallel test impact

## Linting & formatting

- **oxlint** (not ESLint): configured in `oxlint.json`, runs via `npm run lint`
- `@typescript-eslint/no-floating-promises` is set to `warn` — ensure async calls are awaited
- Prettier: single quotes, trailing commas everywhere
- No `build`/`typecheck` script exists — `nest build` is the compile step
